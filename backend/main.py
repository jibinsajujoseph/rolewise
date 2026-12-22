from fastapi import FastAPI, UploadFile, File, Form, Header, HTTPException, Response, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from slowapi import Limiter
from slowapi.util import get_remote_address
from slowapi.errors import RateLimitExceeded
import json
import logging
import os
from dotenv import load_dotenv

from models import (
    ResumeContent, ResumeData, SuggestionsResponse, OptimizeResponse, ErrorResponse,
    CoverLetterRequest, CoverLetterResponse, SuggestRequest, SuggestResponse,
    BuildResumeRequest, MAX_JD_CHARS, QUOTA_FIELDS
)

load_dotenv(override=True)
from parsing import parse_resume_file
from docx_generator import generate_resume_docx
from llm import (
    call_llm,
    validate_grounding,
    LLMError,
    MODEL_SMART,
    EXTRACTION_SYSTEM_PROMPT,
    EXTRACTION_USER_PROMPT_TEMPLATE,
    SUGGESTIONS_SYSTEM_PROMPT,
    SUGGESTIONS_USER_PROMPT_TEMPLATE,
    COVER_LETTER_SYSTEM_PROMPT,
    COVER_LETTER_USER_PROMPT_TEMPLATE
)
from keywords import compute_missing_keywords, flatten_resume_text
from quota import AnalysisQuota

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("rolewise")

app = FastAPI()

# Enable CORS for frontend
cors_origins_str = os.getenv("CORS_ORIGINS", "http://localhost:5173")
cors_origins = [origin.strip() for origin in cors_origins_str.split(",") if origin.strip()]

app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_credentials=False,  # auth travels in headers, never cookies
    allow_methods=["*"],
    allow_headers=["*"],
)

KEY_SOURCE = os.getenv("KEY_SOURCE", "byok").strip().lower()
SERVER_KEY_MODE = KEY_SOURCE == "server"
if SERVER_KEY_MODE and not os.getenv("GEMINI_API_KEY"):
    logger.warning("KEY_SOURCE=server but GEMINI_API_KEY is not set; every LLM request will fail.")

RATE_LIMIT = os.getenv("RATE_LIMIT", "10/hour")


# Note: If deployed behind a reverse proxy (e.g. nginx), get_remote_address
# might return the proxy's IP. The limiter needs the real client IP from
# X-Forwarded-For instead of the proxy's IP.
def get_client_ip(request: Request) -> str:
    if os.getenv("TRUST_PROXY", "false").lower() == "true":
        forwarded_for = request.headers.get("X-Forwarded-For")
        if forwarded_for:
            return forwarded_for.split(",")[0].strip()
    return get_remote_address(request)


# User-facing quota: one unit per successful analysis (/suggest or /optimize).
quota = AnalysisQuota(RATE_LIMIT)

# Hidden abuse protection for the other LLM endpoints (/extract, /cover-letter).
limiter = Limiter(key_func=get_client_ip)
app.state.limiter = limiter


def _error(status_code: int, message: str, request: Request | None = None) -> JSONResponse:
    content = {"error": message}
    if request is not None:
        content["remaining_calls"] = quota.remaining(get_client_ip(request))
        content["limit"] = quota.limit
    return JSONResponse(status_code=status_code, content=content)


def _llm_error_response(e: Exception) -> JSONResponse:
    if isinstance(e, LLMError):
        return _error(e.status_code, str(e))
    logger.exception("Unexpected error while processing request")
    return _error(500, "Something went wrong while processing your request — please try again.")


@app.exception_handler(RateLimitExceeded)
async def custom_rate_limit_exceeded_handler(request: Request, exc: RateLimitExceeded):
    return _error(429, "You've hit the demo's request limit — try again later.", request)


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    errors = exc.errors()
    first = errors[0] if errors else {}
    field = ".".join(str(p) for p in first.get("loc", []) if p not in ("body", "query", "header"))
    if first.get("type") == "string_too_long" and field.endswith("jd_text"):
        message = f"Job description is too long (max {MAX_JD_CHARS:,} characters)."
    else:
        message = first.get("msg", "Invalid request.").removeprefix("Value error, ")
        if field:
            message = f"{field}: {message}"
    return _error(422, message)


def require_access_code(x_access_code: str | None) -> None:
    access_code = os.getenv("ACCESS_CODE")
    if access_code and x_access_code != access_code:
        raise HTTPException(status_code=401, detail="Invalid or missing access code.")


def resolve_api_key(x_gemini_api_key: str | None) -> str:
    """Returns the Gemini key to use, strictly following KEY_SOURCE."""
    if SERVER_KEY_MODE:
        api_key = os.getenv("GEMINI_API_KEY")
        if not api_key:
            raise HTTPException(status_code=500, detail="Server is not configured with an API key.")
        return api_key
    if not x_gemini_api_key or not x_gemini_api_key.strip():
        raise HTTPException(status_code=400, detail="Missing Gemini API key. Please enter it in the configuration panel.")
    return x_gemini_api_key.strip()


def authorize(x_access_code: str | None, x_gemini_api_key: str | None) -> str:
    require_access_code(x_access_code)
    return resolve_api_key(x_gemini_api_key)


def _resume_for_prompt(resume: ResumeContent | dict) -> dict:
    """Resume content as sent to the LLM: never includes response-only quota metadata."""
    if isinstance(resume, ResumeContent):
        return resume.model_dump(exclude=QUOTA_FIELDS)
    return {k: v for k, v in resume.items() if k not in QUOTA_FIELDS}


@app.get("/api/health")
async def health():
    return {"status": "ok"}


@app.get("/api/config")
async def get_config(request: Request):
    # If KEY_SOURCE is 'server', the frontend will NOT prompt for an API key.
    # If it's 'byok' (or anything else), the frontend will require it.
    return {
        "requires_api_key": not SERVER_KEY_MODE,
        "requires_access_code": bool(os.getenv("ACCESS_CODE")),
        "remaining_calls": quota.remaining(get_client_ip(request)),
        "limit": quota.limit,
        "window": quota.window_label,
    }


async def _extract_internal(resume_file: UploadFile, api_key: str):
    max_upload_mb = int(os.getenv("MAX_UPLOAD_MB", 5))
    max_bytes = max_upload_mb * 1024 * 1024
    too_big = f"File exceeds maximum upload size of {max_upload_mb}MB."

    # Reject before reading the whole upload into memory when the size is known.
    if resume_file.size is not None and resume_file.size > max_bytes:
        raise ValueError(too_big)
    content = await resume_file.read()
    if len(content) > max_bytes:
        raise ValueError(too_big)

    filename = resume_file.filename or ""
    original_resume_text = parse_resume_file(filename, content)

    extraction_user_prompt = EXTRACTION_USER_PROMPT_TEMPLATE.format(resume_text=original_resume_text)

    extracted_resume_dict = await call_llm(
        api_key=api_key,
        system_prompt=EXTRACTION_SYSTEM_PROMPT,
        user_prompt=extraction_user_prompt,
        response_schema=ResumeData
    )
    return extracted_resume_dict, original_resume_text


async def _suggest_internal(extracted_resume_dict: dict, jd_text: str, api_key: str, original_resume_text: str = None):
    extracted_resume_dict = _resume_for_prompt(extracted_resume_dict)
    suggestions_user_prompt = SUGGESTIONS_USER_PROMPT_TEMPLATE.format(
        resume_json=json.dumps(extracted_resume_dict, indent=2),
        jd_text=jd_text
    )

    suggestions_result_dict = await call_llm(
        api_key=api_key,
        system_prompt=SUGGESTIONS_SYSTEM_PROMPT,
        user_prompt=suggestions_user_prompt,
        response_schema=SuggestionsResponse,
        model=MODEL_SMART
    )

    if os.getenv("ENABLE_GROUNDING_CHECK", "true").lower() == "true":
        suggestions_result_dict = await validate_grounding(
            suggestions=suggestions_result_dict,
            source_resume=extracted_resume_dict,
            api_key=api_key
        )

    keyword_suggestions = suggestions_result_dict.get("keyword_suggestions", [])
    pseudo_jd_keywords = [{"keyword": kw["keyword"]} for kw in keyword_suggestions]

    text_for_keywords = original_resume_text or flatten_resume_text(extracted_resume_dict)
    missing_keywords = compute_missing_keywords(pseudo_jd_keywords, text_for_keywords)

    for kw in keyword_suggestions:
        kw["present"] = kw["keyword"] not in missing_keywords

    total_keywords = len(keyword_suggestions)
    present_keywords = sum(1 for kw in keyword_suggestions if kw["present"])
    match_score = int((present_keywords / total_keywords) * 100) if total_keywords > 0 else 0

    return {
        "match_score": match_score,
        "summary_suggestion": suggestions_result_dict.get("summary_suggestion"),
        "keyword_suggestions": keyword_suggestions,
        "bullet_suggestions": suggestions_result_dict.get("bullet_suggestions", []),
        "structure_suggestions": suggestions_result_dict.get("structure_suggestions", [])
    }


@app.post("/api/extract", response_model=ResumeContent, responses={400: {"model": ErrorResponse}, 429: {"model": ErrorResponse}})
@limiter.limit(RATE_LIMIT)
async def extract_resume(
    request: Request,
    x_gemini_api_key: str = Header(None, description="User's Gemini API key (BYOK mode only)"),
    x_access_code: str = Header(None, description="Demo access code (optional)"),
    resume_file: UploadFile = File(...)
):
    try:
        api_key = authorize(x_access_code, x_gemini_api_key)
    except HTTPException as e:
        return _error(e.status_code, e.detail)

    try:
        extracted_resume_dict, _ = await _extract_internal(resume_file, api_key)
    except ValueError as e:
        return _error(400, str(e))
    except Exception as e:
        return _llm_error_response(e)

    client_ip = get_client_ip(request)
    extracted_resume_dict["remaining_calls"] = quota.remaining(client_ip)
    extracted_resume_dict["limit"] = quota.limit
    return ResumeContent(**extracted_resume_dict)


@app.post("/api/suggest", response_model=SuggestResponse, responses={400: {"model": ErrorResponse}, 429: {"model": ErrorResponse}})
async def suggest_resume(
    request: Request,
    req: SuggestRequest,
    x_gemini_api_key: str = Header(None, description="User's Gemini API key (BYOK mode only)"),
    x_access_code: str = Header(None, description="Demo access code (optional)"),
):
    client_ip = get_client_ip(request)
    try:
        api_key = authorize(x_access_code, x_gemini_api_key)
        quota.check(client_ip)
    except HTTPException as e:
        return _error(e.status_code, e.detail, request)

    try:
        result = await _suggest_internal(_resume_for_prompt(req.resume), req.jd_text, api_key)
    except Exception as e:
        return _llm_error_response(e)

    quota.record(client_ip)
    return SuggestResponse(
        **result,
        remaining_calls=quota.remaining(client_ip),
        limit=quota.limit
    )


@app.post("/api/optimize", response_model=OptimizeResponse, responses={400: {"model": ErrorResponse}, 429: {"model": ErrorResponse}})
async def optimize_resume(
    request: Request,
    x_gemini_api_key: str = Header(None, description="User's Gemini API key (BYOK mode only)"),
    x_access_code: str = Header(None, description="Demo access code (optional)"),
    resume_file: UploadFile = File(...),
    jd_text: str = Form(...)
):
    client_ip = get_client_ip(request)
    try:
        api_key = authorize(x_access_code, x_gemini_api_key)
        quota.check(client_ip)
    except HTTPException as e:
        return _error(e.status_code, e.detail, request)

    if not jd_text.strip():
        return _error(422, "Job description is required.")
    if len(jd_text) > MAX_JD_CHARS:
        return _error(422, f"Job description is too long (max {MAX_JD_CHARS:,} characters).")

    try:
        extracted_resume_dict, original_resume_text = await _extract_internal(resume_file, api_key)
    except ValueError as e:
        return _error(400, str(e))
    except Exception as e:
        return _llm_error_response(e)

    try:
        suggest_result = await _suggest_internal(extracted_resume_dict, jd_text, api_key, original_resume_text)
    except Exception as e:
        return _llm_error_response(e)

    quota.record(client_ip)
    return OptimizeResponse(
        extracted_resume=extracted_resume_dict,
        remaining_calls=quota.remaining(client_ip),
        limit=quota.limit,
        **suggest_result
    )


@app.post("/api/cover-letter", response_model=CoverLetterResponse, responses={400: {"model": ErrorResponse}, 429: {"model": ErrorResponse}})
@limiter.limit(RATE_LIMIT)
async def generate_cover_letter(
    request: Request,
    req: CoverLetterRequest,
    x_gemini_api_key: str = Header(None),
    x_access_code: str = Header(None),
):
    try:
        api_key = authorize(x_access_code, x_gemini_api_key)
    except HTTPException as e:
        return _error(e.status_code, e.detail)

    try:
        prompt = COVER_LETTER_USER_PROMPT_TEMPLATE.format(
            resume_json=json.dumps(_resume_for_prompt(req.resume), indent=2),
            jd_text=req.jd_text,
        )
        # Upgrading from lite to flash for better prose and strict adherence to no-fabrication rules,
        # accepting a cost/latency tradeoff compared to the extraction step.
        result = await call_llm(
            api_key=api_key,
            system_prompt=COVER_LETTER_SYSTEM_PROMPT,
            user_prompt=prompt,
            response_schema=CoverLetterResponse,
            model=MODEL_SMART
        )
    except Exception as e:
        return _llm_error_response(e)
    return CoverLetterResponse(**result)


@app.post("/api/build-resume", responses={400: {"model": ErrorResponse}})
async def build_resume(
    req: BuildResumeRequest,
    x_access_code: str = Header(None)
):
    # No LLM involved, so only the access code matters here.
    try:
        require_access_code(x_access_code)
    except HTTPException as e:
        return _error(e.status_code, e.detail)

    try:
        docx_buffer = generate_resume_docx(
            resume=req.resume,
            accepted_summary=req.accepted_summary,
            accepted_bullets=req.accepted_bullets
        )
        return Response(
            content=docx_buffer.getvalue(),
            media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            headers={"Content-Disposition": "attachment; filename=Optimized_Resume.docx"}
        )
    except Exception:
        logger.exception("Failed to build resume docx")
        return _error(400, "Couldn't build the resume file — please try again.")
