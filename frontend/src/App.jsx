import { useState, useRef, useEffect } from 'react';
import { UploadCloud, FileText, CheckCircle2, Copy, AlertCircle, Loader2, ArrowRight, Check, FileDown, X } from 'lucide-react';
import './index.css';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:8000';
// Free-tier hosts can take ~60s to wake. Some hold the request open, others return 502/503
// until the app is up, so retry with backoff for about a minute before showing an error.
const CONFIG_RETRY_DELAYS_MS = [2000, 4000, 8000, 15000, 30000];
const CONFIG_REQUEST_TIMEOUT_MS = 75000;
const SLOW_CONNECT_HINT_MS = 3000;

// Reads a JSON body without throwing on HTML error pages (e.g. a host's 502 while the server wakes up).
const readJson = async (res) => {
  try {
    return await res.json();
  } catch {
    return { error: `The server returned an unexpected response (HTTP ${res.status}). Please try again.` };
  }
};

function App() {
  const [step, setStep] = useState(1);
  const [apiKey, setApiKey] = useState('');
  const [accessCode, setAccessCode] = useState('');
  // Server config is unknown until /api/config answers. Until then, render neither the
  // BYOK nor the access-code inputs, so server-mode deployments never flash the key prompt.
  const [config, setConfig] = useState({ status: 'loading', requiresApiKey: false, requiresAccessCode: false });
  const [isSlowConnect, setIsSlowConnect] = useState(false);
  const [configAttempt, setConfigAttempt] = useState(0);
  const configReady = config.status === 'ready';
  const requiresApiKey = configReady && config.requiresApiKey;
  const requiresAccessCode = configReady && config.requiresAccessCode;
  const [loadingStage, setLoadingStage] = useState('');
  const [buildError, setBuildError] = useState('');
  const [resumeFile, setResumeFile] = useState(null);
  const [jdText, setJdText] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  
  const [extractedResume, setExtractedResume] = useState(null);
  const [matchScore, setMatchScore] = useState(0);
  const [summarySuggestion, setSummarySuggestion] = useState(null);
  const [keywordSuggestions, setKeywordSuggestions] = useState([]);
  const [bulletSuggestions, setBulletSuggestions] = useState([]);
  const [structureSuggestions, setStructureSuggestions] = useState([]);
  
  const [coverLetterVariants, setCoverLetterVariants] = useState(null);
  const [coverLetterVariant, setCoverLetterVariant] = useState('detailed');
  const [isGeneratingCoverLetter, setIsGeneratingCoverLetter] = useState(false);
  const [coverLetterError, setCoverLetterError] = useState('');
  const [copiedItems, setCopiedItems] = useState({});
  const [expandedKeyword, setExpandedKeyword] = useState(null);
  const [activeModal, setActiveModal] = useState(null);
  const [rateLimitInfo, setRateLimitInfo] = useState(null);
  const [acceptedSuggestions, setAcceptedSuggestions] = useState({ summary: null, bullets: {} });
  const [isBuildingResume, setIsBuildingResume] = useState(false);
  const fileInputRef = useRef(null);
  const coverLetterRef = useRef(null);

  useEffect(() => {
    if (coverLetterRef.current && coverLetterVariants) {
      coverLetterRef.current.style.height = 'auto';
      coverLetterRef.current.style.height = coverLetterRef.current.scrollHeight + 'px';
    }
  }, [coverLetterVariants, coverLetterVariant]);

  useEffect(() => {
    let cancelled = false;
    let retryTimer;
    setConfig(prev => ({ ...prev, status: 'loading' }));
    setIsSlowConnect(false);
    const slowTimer = setTimeout(() => !cancelled && setIsSlowConnect(true), SLOW_CONNECT_HINT_MS);

    const load = async (attempt) => {
      try {
        const res = await fetch(`${API_URL}/api/config`, { signal: AbortSignal.timeout(CONFIG_REQUEST_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (cancelled) return;
        clearTimeout(slowTimer);
        setConfig({
          status: 'ready',
          requiresApiKey: Boolean(data.requires_api_key),
          requiresAccessCode: Boolean(data.requires_access_code),
        });
        if (data.limit != null && data.remaining_calls != null) {
          setRateLimitInfo({ limit: data.limit, remaining: data.remaining_calls, window: data.window || 'hour' });
        }
      } catch (err) {
        if (cancelled) return;
        if (attempt < CONFIG_RETRY_DELAYS_MS.length) {
          retryTimer = setTimeout(() => load(attempt + 1), CONFIG_RETRY_DELAYS_MS[attempt]);
        } else {
          console.error('Failed to fetch config:', err);
          clearTimeout(slowTimer);
          setConfig(prev => ({ ...prev, status: 'error' }));
        }
      }
    };
    load(0);

    return () => {
      cancelled = true;
      clearTimeout(slowTimer);
      clearTimeout(retryTimer);
    };
  }, [configAttempt]);

  const authHeaders = () => {
    const headers = {};
    if (requiresApiKey) headers['X-Gemini-Api-Key'] = apiKey.trim();
    if (requiresAccessCode) headers['X-Access-Code'] = accessCode.trim();
    return headers;
  };

  const credentialsReady = configReady && (!requiresApiKey || apiKey.trim()) && (!requiresAccessCode || accessCode.trim());
  const canOptimize = credentialsReady && resumeFile && jdText.trim() && !isLoading;
  const updateRateLimit = (data) => {
    if (data && data.remaining_calls != null && data.limit != null) {
      setRateLimitInfo(prev => ({ limit: data.limit, remaining: data.remaining_calls, window: prev?.window || 'hour' }));
    }
  };

  const processFile = (file) => {
    if (file) {
      const name = file.name.toLowerCase();
      if (name.endsWith('.pdf') || name.endsWith('.docx')) {
        setResumeFile(file);
        setExtractedResume(null);
        setError('');
      } else {
        setError('Please upload a PDF or DOCX file.');
        setResumeFile(null);
        setExtractedResume(null);
      }
    }
  };

  const handleFileChange = (e) => {
    processFile(e.target.files[0]);
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      processFile(e.dataTransfer.files[0]);
    }
  };

  const handleOptimize = async () => {
    setIsLoading(true);
    setError('');
    
    try {
      const headers = authHeaders();
      let currentExtractedResume = extractedResume;

      if (!currentExtractedResume) {
        setLoadingStage('Reading your resume…');
        const formData = new FormData();
        formData.append('resume_file', resumeFile);

        const extractRes = await fetch(`${API_URL}/api/extract`, {
          method: 'POST',
          headers,
          body: formData,
        });
        
        const extractData = await readJson(extractRes);
        updateRateLimit(extractData);
        
        if (!extractRes.ok) {
          throw new Error(extractData.error || 'Failed to extract resume content');
        }
        
        currentExtractedResume = extractData;
        setExtractedResume(currentExtractedResume);
      }
      
      setLoadingStage('Tailoring suggestions to the role…');
      const suggestRes = await fetch(`${API_URL}/api/suggest`, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          resume: currentExtractedResume,
          jd_text: jdText
        })
      });
      
      const suggestData = await readJson(suggestRes);
      updateRateLimit(suggestData);
      
      if (!suggestRes.ok) {
        throw new Error(suggestData.error || 'Failed to generate suggestions');
      }
      
      setMatchScore(suggestData.match_score || 0);
      setSummarySuggestion(suggestData.summary_suggestion);
      setKeywordSuggestions(suggestData.keyword_suggestions || []);
      setBulletSuggestions(suggestData.bullet_suggestions || []);
      setStructureSuggestions(suggestData.structure_suggestions || []);
      setCoverLetterVariants(null);
      setCopiedItems({});
      setStep(2);
    } catch (err) {
      setError(err.message);
    } finally {
      setIsLoading(false);
      setLoadingStage('');
    }
  };



  const handleToggleAccept = (type, id, value) => {
    setAcceptedSuggestions(prev => {
      const newState = { ...prev };
      if (type === 'summary') {
        newState.summary = prev.summary === value ? null : value;
      } else if (type === 'bullets') {
        newState[type] = { ...prev[type] };
        newState[type][id] = prev[type][id] === value ? null : value;
      }
      return newState;
    });
  };

  const handleBuildResume = async () => {
    setIsBuildingResume(true);
    setBuildError('');
    try {
      const acceptedBullets = {};
      Object.entries(acceptedSuggestions.bullets).forEach(([original, isAccepted]) => {
        if (isAccepted) {
          const suggestion = bulletSuggestions.find(b => b.original_bullet === original);
          if (suggestion) acceptedBullets[original] = suggestion.suggested_bullet;
        }
      });
      
      const response = await fetch(`${API_URL}/api/build-resume`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resume: extractedResume,
          accepted_summary: acceptedSuggestions.summary === true ? summarySuggestion.suggested : null,
          accepted_bullets: acceptedBullets
        })
      });
      
      if (!response.ok) {
        const data = await readJson(response);
        throw new Error(data.error || 'Failed to build resume');
      }
      
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'Optimized_Resume.docx';
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      a.remove();
    } catch (err) {
      console.error(err);
      setBuildError(err.message);
    } finally {
      setIsBuildingResume(false);
    }
  };

  const handleCopyItem = async (text, id) => {
    if (text) {
      await navigator.clipboard.writeText(text);
      setCopiedItems(prev => ({ ...prev, [id]: true }));
      setTimeout(() => setCopiedItems(prev => ({ ...prev, [id]: false })), 2000);
    }
  };

  const handleGenerateCoverLetter = async () => {
    setIsGeneratingCoverLetter(true);
    setCoverLetterError('');
    try {
      const headers = { ...authHeaders(), 'Content-Type': 'application/json' };
      const response = await fetch(`${API_URL}/api/cover-letter`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          resume: extractedResume,
          jd_text: jdText
        })
      });
      const data = await readJson(response);
      if (!response.ok) throw new Error(data.error || 'Failed to generate cover letter');
      setCoverLetterVariants({
        detailed: data.cover_letter_detailed,
        concise: data.cover_letter_concise
      });
      setCoverLetterVariant('detailed');
    } catch (err) {
      setCoverLetterError(err.message);
    } finally {
      setIsGeneratingCoverLetter(false);
    }
  };

  const resetFlow = () => {
    if ((step === 2 || step === 3) && !window.confirm("Are you sure you want to start over? Any unsaved analysis will be lost.")) {
      return;
    }
    setStep(1);
    setJdText('');
    setExtractedResume(null);
    setResumeFile(null);
    setMatchScore(0);
    setSummarySuggestion(null);
    setKeywordSuggestions([]);
    setBulletSuggestions([]);
    setStructureSuggestions([]);
    setCoverLetterVariants(null);
    setCoverLetterError('');
    setBuildError('');
    setExpandedKeyword(null);
    setAcceptedSuggestions({ summary: null, bullets: {} });
  };

  const tryAnotherJD = () => {
    setStep(3);
    setJdText('');
    setMatchScore(0);
    setSummarySuggestion(null);
    setKeywordSuggestions([]);
    setBulletSuggestions([]);
    setStructureSuggestions([]);
    setCoverLetterVariants(null);
    setCoverLetterError('');
    setBuildError('');
    setExpandedKeyword(null);
    setAcceptedSuggestions({ summary: null, bullets: {} });
  };

  const quotaText = rateLimitInfo
    ? `${rateLimitInfo.remaining} of ${rateLimitInfo.limit} analyses left this ${rateLimitInfo.window || 'hour'}`
    : null;

  const renderLoadingLabel = () => (
    <>
      <Loader2 size={18} className="animate-spin" />
      {loadingStage || 'Analyzing…'}
    </>
  );

  return (
    <div className="app-container">
      <header className="app-header">
        <div className="brand">
          <FileText size={24} />
          Rolewise
        </div>
        <div className="nav-links">
          <span className="nav-link active">Optimizer</span>
        </div>
        <button className="btn btn-primary" onClick={resetFlow} style={{ padding: '8px 16px' }}>
          Start Over
        </button>
      </header>

      <main className="container" style={{ maxWidth: step === 2 ? '1400px' : '1280px' }}>
        
        {step === 1 && (
          <div className="step-container">
            <div className="text-center mb-6">
              <h1 className="mb-2">Optimize Your Resume</h1>
              <p style={{ color: 'var(--secondary)', maxWidth: '600px', margin: '0 auto' }}>
                Upload your current resume and paste the target job description. Our AI will analyze ATS compatibility and suggest precise improvements.
              </p>
            </div>

            {config.status === 'loading' && (
              <div className="card mb-6 max-w-3xl mx-auto flex items-center gap-2" role="status" aria-live="polite" style={{ color: 'var(--secondary)', fontSize: '14px' }}>
                <Loader2 size={16} className="animate-spin" style={{ flexShrink: 0 }} />
                {isSlowConnect
                  ? 'Waking up the server — the first load can take up to a minute.'
                  : 'Connecting to server…'}
              </div>
            )}

            {config.status === 'error' && (
              <div className="card mb-6 max-w-3xl mx-auto flex justify-between items-center flex-wrap gap-4" role="alert" style={{ backgroundColor: '#fff1f2', borderColor: '#fecdd3' }}>
                <div className="flex items-center gap-2" style={{ color: '#be123c', fontSize: '14px' }}>
                  <AlertCircle size={18} style={{ flexShrink: 0 }} />
                  Couldn't reach the Rolewise server. Check your connection and try again.
                </div>
                <button className="btn btn-secondary" onClick={() => setConfigAttempt(n => n + 1)} style={{ padding: '6px 12px' }}>
                  Retry
                </button>
              </div>
            )}

            {(requiresApiKey || requiresAccessCode) && (
              <div className="card mb-6 max-w-3xl mx-auto">
                <label className="label">Configuration</label>
                {requiresApiKey && (
                  <div style={{ marginBottom: requiresAccessCode ? '12px' : '0' }}>
                    <input
                      type="password"
                      className="input"
                      placeholder="Enter your Gemini API key"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                    />
                    <p style={{ fontSize: '12px', color: 'var(--secondary)', marginTop: '8px' }}>
                      Your key is never stored and only used for this session.
                    </p>
                  </div>
                )}
                {requiresAccessCode && (
                  <div>
                    <input
                      type="password"
                      className="input"
                      placeholder="Enter demo access code"
                      value={accessCode}
                      onChange={(e) => setAccessCode(e.target.value)}
                    />
                    <p style={{ fontSize: '12px', color: 'var(--secondary)', marginTop: '8px' }}>
                      This demo requires an access code.
                    </p>
                  </div>
                )}
              </div>
            )}

            <div className="grid">
              <div className="card h-full flex flex-col">
                <div className="flex justify-between items-center mb-4">
                  <label className="label mb-0" style={{ fontSize: '16px', color: 'var(--primary)' }}>1. Upload Resume</label>
                  <span className="chip" style={{ fontSize: '11px' }}>PDF, DOCX</span>
                </div>
                
                <input
                  type="file"
                  accept=".pdf,.docx"
                  className="input"
                  style={{ display: 'none' }}
                  ref={fileInputRef}
                  onChange={handleFileChange}
                />
                
                <div 
                  className={`upload-dropzone flex-grow ${isDragging ? 'dragging' : ''}`}
                  onClick={() => fileInputRef.current?.click()}
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  style={{
                    backgroundColor: isDragging ? '#f0fdf4' : '',
                    borderColor: isDragging ? 'var(--tertiary)' : ''
                  }}
                >
                  <UploadCloud size={40} color="var(--tertiary)" style={{ margin: '0 auto', marginBottom: '16px' }} />
                  {resumeFile ? (
                    <>
                      <p style={{ fontWeight: 600, color: 'var(--primary)', marginBottom: '4px' }}>{resumeFile.name}</p>
                      <p style={{ fontSize: '13px', color: 'var(--tertiary)' }}>Click to replace file</p>
                    </>
                  ) : (
                    <>
                      <p style={{ fontWeight: 600, color: 'var(--primary)', marginBottom: '4px' }}>Drag and drop your file here</p>
                      <p style={{ fontSize: '14px', color: 'var(--secondary)', marginBottom: '16px' }}>or click to browse files</p>
                      <button className="btn btn-secondary" style={{ pointerEvents: 'none' }}>Select File</button>
                    </>
                  )}
                </div>
              </div>

              <div className="card h-full flex flex-col">
                <label className="label mb-4" style={{ fontSize: '16px', color: 'var(--primary)' }}>2. Target Job Description</label>
                <textarea
                  className="textarea flex-grow"
                  placeholder="Paste the full job description here... Our ATS engine will extract key skills, required experience, and analyze the language to score your resume's match."
                  value={jdText}
                  onChange={(e) => setJdText(e.target.value)}
                />
              </div>
            </div>

            {error && (
              <div className="error-text justify-center mt-6">
                <AlertCircle size={18} />
                {error}
              </div>
            )}

            <div className="action-bar mt-6 card flex justify-between items-center flex-wrap gap-4" style={{ backgroundColor: 'var(--surface-container-low)' }}>
              <div>
                <p style={{ fontWeight: 600, color: 'var(--primary)' }}>Ready for Analysis</p>
                <p style={{ fontSize: '14px', color: 'var(--secondary)' }}>Upload both a resume and job description to proceed.</p>
                {quotaText && (
                  <p style={{ fontSize: '12px', color: 'var(--tertiary)', marginTop: '4px' }}>
                    {quotaText}
                  </p>
                )}
              </div>
              <button 
                className="btn btn-primary"
                style={{ padding: '12px 24px' }}
                disabled={!canOptimize}
                onClick={handleOptimize}
              >
                {isLoading ? renderLoadingLabel() : config.status === 'loading' ? (
                  <>
                    <Loader2 size={18} className="animate-spin" />
                    Connecting…
                  </>
                ) : (
                  <>
                    Start Optimization <ArrowRight size={18} />
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="step-container">
            <div className="sticky-action-bar flex justify-between items-center flex-wrap gap-4">
              <div className="flex items-center gap-2 cursor-pointer" onClick={resetFlow} style={{ color: 'var(--secondary)' }}>
                 <ArrowRight size={16} style={{ transform: 'rotate(180deg)' }}/> Start Over
              </div>
              <div className="flex gap-4">
                {(acceptedSuggestions.summary === true || Object.values(acceptedSuggestions.bullets).some(v => v === true)) && (
                  <button className="btn btn-primary" onClick={handleBuildResume} disabled={isBuildingResume} style={{ padding: '8px 16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                    {isBuildingResume ? <Loader2 size={16} className="animate-spin" /> : <FileDown size={16} />}
                    Build Resume
                  </button>
                )}
                <button className="btn btn-secondary" onClick={tryAnotherJD} style={{ padding: '8px 16px' }}>
                  Try Another JD
                </button>
              </div>
            </div>

            {buildError && (
              <div className="error-text justify-center max-w-4xl mx-auto" role="alert" style={{ marginBottom: '16px' }}>
                <AlertCircle size={18} />
                Couldn't build your resume: {buildError}
              </div>
            )}

            <div className="suggestions-layout flex flex-col gap-6 max-w-4xl mx-auto w-full">
               
               <div className="card text-center mb-2" style={{ padding: '32px' }}>
                 <div style={{
                   fontSize: '56px',
                   fontWeight: '800',
                   color: matchScore < 50 ? '#be123c' : matchScore <= 75 ? '#d97706' : '#16a34a',
                   lineHeight: '1',
                   marginBottom: '12px'
                 }}>
                   {matchScore}%
                 </div>
                 <div style={{ fontSize: '18px', fontWeight: '600', color: 'var(--primary)' }}>
                   Keyword Match
                 </div>
               </div>

               {summarySuggestion && (
                 <div className="card">
                    <div className="flex justify-between items-start mb-4 flex-wrap gap-4">
                      <label className="label mb-0" style={{ fontSize: '16px', color: 'var(--primary)', display: 'flex', alignItems: 'center', gap: '8px' }}>
                        Summary Suggestion
                        {summarySuggestion.needs_review && (
                          <span title="This suggestion may contain unverified claims. Please review carefully." style={{ color: '#f59e0b', cursor: 'help', display: 'flex' }}>
                            <AlertCircle size={16} />
                          </span>
                        )}
                      </label>
                      <div className="flex gap-2">
                        <button 
                          className="btn btn-secondary" 
                          onClick={() => handleToggleAccept('summary', 'summary', true)} 
                          style={{ padding: '6px 12px', backgroundColor: acceptedSuggestions.summary === true ? '#f0fdf4' : '', borderColor: acceptedSuggestions.summary === true ? '#16a34a' : '', color: acceptedSuggestions.summary === true ? '#16a34a' : '' }}
                        >
                          <Check size={14} /> Accept
                        </button>
                        <button 
                          className="btn btn-secondary" 
                          onClick={() => handleToggleAccept('summary', 'summary', false)} 
                          style={{ padding: '6px 12px', backgroundColor: acceptedSuggestions.summary === false ? '#fef2f2' : '', borderColor: acceptedSuggestions.summary === false ? '#dc2626' : '', color: acceptedSuggestions.summary === false ? '#dc2626' : '' }}
                        >
                          <X size={14} /> Reject
                        </button>
                        <button className="btn btn-secondary" onClick={() => handleCopyItem(summarySuggestion.suggested, 'summary')} style={{ padding: '6px 12px' }}>
                          {copiedItems['summary'] ? <CheckCircle2 size={14} /> : <Copy size={14} />} {copiedItems['summary'] ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    </div>
                    {summarySuggestion.original && (
                      <div className="diff-old mb-2">{summarySuggestion.original}</div>
                    )}
                    <div className="diff-new mb-3">{summarySuggestion.suggested}</div>
                    <p style={{ fontSize: '13px', color: 'var(--secondary)' }}><strong>Why:</strong> {summarySuggestion.rationale}</p>
                 </div>
               )}

               <div className="card">
                  <label className="label" style={{ fontSize: '16px', color: 'var(--primary)', marginBottom: '16px' }}>Keyword Strategy</label>
                  {keywordSuggestions.length === 0 ? (
                    <p style={{ fontSize: '14px', color: 'var(--secondary)' }}>No keyword suggestions here — this section looks strong.</p>
                  ) : (
                    <div className="flex flex-col gap-4">
                      <div className="flex flex-wrap gap-2">
                        {keywordSuggestions.map((kw, idx) => (
                          <span 
                            key={idx} 
                            onClick={() => setExpandedKeyword(expandedKeyword === idx ? null : idx)}
                            className="chip cursor-pointer" 
                            style={{ 
                              backgroundColor: kw.present ? '#f0fdf4' : '#fff1f2', 
                              borderColor: kw.present ? '#86efac' : '#fecdd3', 
                              color: kw.present ? '#16a34a' : '#be123c',
                              opacity: expandedKeyword === idx ? 0.7 : 1
                            }}
                          >
                            {kw.keyword}
                          </span>
                        ))}
                      </div>
                      
                      {expandedKeyword !== null && keywordSuggestions[expandedKeyword] && (
                        <div className="suggestion-item" style={{ backgroundColor: 'var(--surface-container-lowest)' }}>
                          <div className="flex justify-between items-start mb-2 flex-wrap gap-4">
                            <div>
                              <span style={{ fontWeight: 600, color: 'var(--primary)' }}>{keywordSuggestions[expandedKeyword].keyword}</span>
                              <span style={{ marginLeft: '8px', fontSize: '12px', color: 'var(--secondary)', textTransform: 'capitalize' }}>
                                ({keywordSuggestions[expandedKeyword].importance}, {keywordSuggestions[expandedKeyword].present ? 'Present' : 'Missing'})
                              </span>
                            </div>
                            <div className="flex gap-2">
                              <button className="btn btn-secondary" onClick={() => handleCopyItem(keywordSuggestions[expandedKeyword].suggestion, `kw-${expandedKeyword}`)} style={{ padding: '4px 8px', fontSize: '12px' }} title="Copy">
                                {copiedItems[`kw-${expandedKeyword}`] ? <CheckCircle2 size={12} /> : <Copy size={12} />}
                              </button>
                            </div>
                          </div>
                          <p style={{ fontSize: '14px', color: 'var(--on-surface)' }}>{keywordSuggestions[expandedKeyword].suggestion}</p>
                        </div>
                      )}
                    </div>
                  )}
               </div>

               <div className="card">
                  <label className="label" style={{ fontSize: '16px', color: 'var(--primary)', marginBottom: '16px' }}>Bullet Improvements</label>
                  {bulletSuggestions.length === 0 ? (
                    <p style={{ fontSize: '14px', color: 'var(--secondary)' }}>No bullet suggestions here — this section looks strong.</p>
                  ) : (
                    <div className="flex flex-col gap-6">
                      {Array.from(new Set(bulletSuggestions.map(b => b.section))).map((section) => (
                        <div key={section}>
                          <div className="suggestion-section">{section}</div>
                          <div className="flex flex-col gap-4">
                            {bulletSuggestions.filter(b => b.section === section).map((bullet, bIdx) => (
                              <div key={bIdx} className="suggestion-item relative group">
                                <div className="diff-old mb-2">{bullet.original_bullet}</div>
                                <div className="diff-new mb-3 flex flex-col relative">
                                  <span>
                                    {bullet.suggested_bullet.includes('[') && bullet.suggested_bullet.includes(']') ? (
                                      <span style={{ display: 'inline-block' }}>
                                        {bullet.suggested_bullet.split(/(\[.*?\])/g).map((part, i) => 
                                          part.startsWith('[') && part.endsWith(']') ? 
                                          <span key={i} style={{ backgroundColor: '#fef08a', color: '#854d0e', padding: '2px 4px', borderRadius: '4px', fontSize: '12px', fontWeight: 600 }}>{part}</span> 
                                          : part
                                        )}
                                      </span>
                                    ) : (
                                      bullet.suggested_bullet
                                    )}
                                  </span>
                                  {bullet.needs_review && (
                                    <div style={{ marginTop: '8px', fontSize: '12px', color: '#f59e0b', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                      <AlertCircle size={14} />
                                      <span>May contain unverified claims. Review carefully.</span>
                                    </div>
                                  )}
                                </div>
                                <p style={{ fontSize: '13px', color: 'var(--secondary)' }}><strong>Why:</strong> {bullet.reason}</p>
                                <div className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity flex gap-2" style={{ backgroundColor: '#ffffff', boxShadow: '0 1px 3px rgba(0,0,0,0.1)', padding: '4px', borderRadius: '6px' }}>
                                  <button 
                                    className="btn btn-secondary" 
                                    onClick={() => handleToggleAccept('bullets', bullet.original_bullet, true)} 
                                    style={{ padding: '4px 8px', fontSize: '12px', border: 'none', backgroundColor: acceptedSuggestions.bullets[bullet.original_bullet] === true ? '#f0fdf4' : 'transparent', color: acceptedSuggestions.bullets[bullet.original_bullet] === true ? '#16a34a' : 'var(--secondary)' }}
                                    title="Accept"
                                  >
                                    <Check size={14} />
                                  </button>
                                  <button 
                                    className="btn btn-secondary" 
                                    onClick={() => handleToggleAccept('bullets', bullet.original_bullet, false)} 
                                    style={{ padding: '4px 8px', fontSize: '12px', border: 'none', backgroundColor: acceptedSuggestions.bullets[bullet.original_bullet] === false ? '#fef2f2' : 'transparent', color: acceptedSuggestions.bullets[bullet.original_bullet] === false ? '#dc2626' : 'var(--secondary)' }}
                                    title="Reject"
                                  >
                                    <X size={14} />
                                  </button>
                                  <div style={{ width: '1px', backgroundColor: 'var(--outline)', margin: '4px 0' }}></div>
                                  <button 
                                    className="btn btn-secondary" 
                                    onClick={() => handleCopyItem(bullet.suggested_bullet, `bullet-${section}-${bIdx}`)} 
                                    style={{ padding: '4px 8px', fontSize: '12px', border: 'none' }}
                                    title="Copy"
                                  >
                                    {copiedItems[`bullet-${section}-${bIdx}`] ? <CheckCircle2 size={14} /> : <Copy size={14} />}
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
               </div>

               {structureSuggestions.length > 0 && (
                 <div className="card">
                    <label className="label" style={{ fontSize: '16px', color: 'var(--primary)', marginBottom: '16px' }}>Structure & Formatting</label>
                    <p style={{ fontSize: '13px', color: 'var(--secondary)', marginBottom: '12px' }}>
                      These aren't applied automatically in "Build Resume" — apply formatting and ordering changes manually in the exported file.
                    </p>
                    <ul style={{ listStyleType: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '12px' }}>
                      {structureSuggestions.map((st, i) => (
                        <li key={i} style={{ borderBottom: i < structureSuggestions.length - 1 ? '1px solid var(--outline)' : 'none', paddingBottom: i < structureSuggestions.length - 1 ? '12px' : '0' }}>
                          <p style={{ fontWeight: 600, color: 'var(--primary)', fontSize: '14px', marginBottom: '4px' }}>{st.title}</p>
                          <p style={{ fontSize: '14px', color: 'var(--secondary)' }}>{st.detail}</p>
                        </li>
                      ))}
                    </ul>
                 </div>
               )}

               <div className="card text-center mb-12" style={{ backgroundColor: 'var(--surface-container-low)' }}>
                  <label className="label mb-2" style={{ fontSize: '16px', color: 'var(--primary)' }}>Final Touch</label>
                  <p style={{ fontSize: '14px', color: 'var(--secondary)', marginBottom: '16px', maxWidth: '500px', margin: '0 auto 16px auto' }}>
                    Need a cover letter tailored to this role? We can generate a concise, factual draft based on your verified resume.
                  </p>
                  
                  {coverLetterVariants ? (
                    <div className="text-left mt-6">
                      <div className="flex justify-between items-center mb-4 flex-wrap gap-4">
                        <span style={{ fontWeight: 600, color: 'var(--primary)' }}>Generated Cover Letter</span>
                        <div style={{ display: 'flex', gap: '8px', backgroundColor: 'var(--surface)', padding: '4px', borderRadius: '8px', border: '1px solid var(--outline)' }}>
                          <button 
                            className={`btn ${coverLetterVariant === 'detailed' ? 'btn-primary' : 'btn-secondary'}`}
                            onClick={() => setCoverLetterVariant('detailed')}
                            style={{ padding: '4px 12px', fontSize: '13px', border: 'none', boxShadow: coverLetterVariant === 'detailed' ? '' : 'none', backgroundColor: coverLetterVariant === 'detailed' ? '' : 'transparent' }}
                          >
                            Detailed
                          </button>
                          <button 
                            className={`btn ${coverLetterVariant === 'concise' ? 'btn-primary' : 'btn-secondary'}`}
                            onClick={() => setCoverLetterVariant('concise')}
                            style={{ padding: '4px 12px', fontSize: '13px', border: 'none', boxShadow: coverLetterVariant === 'concise' ? '' : 'none', backgroundColor: coverLetterVariant === 'concise' ? '' : 'transparent' }}
                          >
                            Concise
                          </button>
                        </div>
                        <button className="btn btn-primary" onClick={() => handleCopyItem(coverLetterVariants[coverLetterVariant], 'coverLetter')} style={{ padding: '6px 12px' }}>
                          {copiedItems['coverLetter'] ? <CheckCircle2 size={14} /> : <Copy size={14} />} {copiedItems['coverLetter'] ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                      <textarea
                        ref={coverLetterRef}
                        className="suggestion-item p-6 w-full"
                        style={{ 
                          backgroundColor: '#ffffff', 
                          fontSize: '14px', 
                          lineHeight: '1.6', 
                          resize: 'vertical',
                          overflow: 'hidden',
                          fontFamily: 'inherit',
                          minHeight: '200px'
                        }}
                        value={coverLetterVariants[coverLetterVariant]}
                        onChange={(e) => setCoverLetterVariants(prev => ({ ...prev, [coverLetterVariant]: e.target.value }))}
                      />
                    </div>
                  ) : (
                    <div className="flex flex-col items-center gap-4">
                      <button 
                        className="btn btn-primary" 
                        onClick={handleGenerateCoverLetter} 
                        disabled={isGeneratingCoverLetter}
                        style={{ padding: '12px 24px' }}
                      >
                        {isGeneratingCoverLetter ? <><Loader2 size={16} className="animate-spin" /> Generating...</> : 'Generate Cover Letter'}
                      </button>
                      {coverLetterError && (
                        <div className="error-text justify-center" style={{ marginTop: '0', fontSize: '13px', backgroundColor: '#fff1f2', border: '1px solid #fecdd3', padding: '8px 12px', borderRadius: '6px', color: '#be123c', maxWidth: '100%', wordBreak: 'break-word', textAlign: 'left', display: 'flex', alignItems: 'flex-start' }}>
                          <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
                          <span style={{ marginLeft: '8px' }}>{coverLetterError}</span>
                        </div>
                      )}
                    </div>
                  )}
               </div>

            </div>

          </div>
        )}

        {step === 3 && (
          <div className="step-container">
            <div className="text-center mb-6">
              <h1 className="mb-2">New Target Role</h1>
              <p style={{ color: 'var(--secondary)', maxWidth: '600px', margin: '0 auto' }}>
                Your resume is already analyzed. Paste a new job description to generate fresh insights instantly.
              </p>
            </div>
            
            <div className="card max-w-4xl mx-auto flex flex-col" style={{ minHeight: '300px' }}>
              <label className="label mb-4" style={{ fontSize: '16px', color: 'var(--primary)' }}>Target Job Description</label>
              <textarea
                className="textarea flex-grow"
                placeholder="Paste the full job description here..."
                value={jdText}
                onChange={(e) => setJdText(e.target.value)}
              />
            </div>

            {error && (
              <div className="error-text justify-center mt-6 max-w-4xl mx-auto">
                <AlertCircle size={18} />
                {error}
              </div>
            )}

            <div className="action-bar mt-6 card flex justify-between items-center flex-wrap gap-4 max-w-4xl mx-auto" style={{ backgroundColor: 'var(--surface-container-low)' }}>
              <div>
                <p style={{ fontWeight: 600, color: 'var(--primary)' }}>Ready for Analysis</p>
                <p style={{ fontSize: '14px', color: 'var(--secondary)' }}>Generate new suggestions instantly without re-uploading.</p>
                {quotaText && (
                  <p style={{ fontSize: '12px', color: 'var(--tertiary)', marginTop: '4px' }}>
                    {quotaText}
                  </p>
                )}
              </div>
              <button 
                className="btn btn-primary"
                style={{ padding: '12px 24px' }}
                disabled={!(credentialsReady && jdText.trim() && !isLoading)}
                onClick={handleOptimize}
              >
                {isLoading ? renderLoadingLabel() : (
                  <>
                    Generate Insights <ArrowRight size={18} />
                  </>
                )}
              </button>
            </div>
          </div>
        )}
      </main>

      {activeModal && (
        <div className="modal-overlay" onClick={() => setActiveModal(null)} style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.5)', zIndex: 1000, display: 'flex', justifyContent: 'center', alignItems: 'center', padding: '24px' }}>
          <div className="card modal-content" onClick={e => e.stopPropagation()} style={{ backgroundColor: 'var(--surface)', maxWidth: '600px', width: '100%', maxHeight: '90vh', overflowY: 'auto', position: 'relative' }}>
            <button className="btn btn-secondary" onClick={() => setActiveModal(null)} style={{ position: 'absolute', top: '16px', right: '16px', padding: '4px 8px' }}>Close</button>
            
            {activeModal === 'privacy' && (
              <div>
                <h2 className="mb-4">Privacy Policy</h2>
                <div className="flex flex-col gap-4" style={{ fontSize: '14px', color: 'var(--on-surface)', lineHeight: '1.6' }}>
                  <p><strong>Your Data is Yours.</strong> At Rolewise AI, we take your privacy seriously. Here is exactly how we handle your data:</p>
                  
                  <div>
                    <h3 style={{ fontSize: '16px', marginBottom: '8px' }}>What is sent to our servers:</h3>
                    <ul style={{ paddingLeft: '24px', listStyleType: 'disc' }}>
                      <li>Your resume file (PDF or DOCX)</li>
                      <li>The Job Description text you provide</li>
                      {requiresApiKey && <li>Your Gemini API key (sent securely as an HTTP header)</li>}
                    </ul>
                  </div>

                  <div>
                    <h3 style={{ fontSize: '16px', marginBottom: '8px' }}>How it is processed:</h3>
                    <ul style={{ paddingLeft: '24px', listStyleType: 'disc' }}>
                      <li><strong>No Storage:</strong> Resumes and Job Descriptions are processed in-memory and are <strong>not persisted or saved</strong> on our servers.</li>
                      <li><strong>AI Processing:</strong> To generate suggestions, the text of your resume and the job description is sent to Google's Gemini API, where it is handled under Google's API terms.</li>
                      {requiresApiKey && <li><strong>API Key Security:</strong> Your Gemini API key is only forwarded to the Gemini API during your request. It is <strong>never logged, cached, or saved</strong> by Rolewise AI.</li>}
                    </ul>
                  </div>
                  
                  <p style={{ marginTop: '8px' }}>By using this tool, you agree to this processing purely for the purpose of generating your optimization report.</p>
                </div>
              </div>
            )}
            
            {activeModal === 'terms' && (
              <div>
                <h2 className="mb-4">Terms of Service</h2>
                <p style={{ fontSize: '14px', color: 'var(--secondary)' }}>
                  This is a placeholder for the Terms of Service. By using this tool, you accept that it is provided "as is" for demonstration and optimization purposes.
                </p>
              </div>
            )}

            {activeModal === 'contact' && (
              <div>
                <h2 className="mb-4">Contact</h2>
                <p style={{ fontSize: '14px', color: 'var(--secondary)' }}>
                  This is a placeholder for Contact information. 
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      <footer className="app-footer text-center" style={{ padding: '48px 24px', backgroundColor: 'var(--surface-container-high)', marginTop: '48px' }}>
        <h3 className="mb-4">Rolewise AI</h3>
        <div className="flex justify-center gap-4 mb-4" style={{ fontSize: '13px', color: 'var(--on-surface-variant)' }}>
          <span onClick={() => setActiveModal('privacy')} className="footer-link">Privacy Policy</span>
          <span onClick={() => setActiveModal('terms')} className="footer-link">Terms of Service</span>
          <span onClick={() => setActiveModal('contact')} className="footer-link">Contact</span>
        </div>
        <p style={{ fontSize: '12px', color: 'var(--secondary)', fontFamily: 'var(--font-mono)' }}>© {new Date().getFullYear()} Rolewise AI. Precision Career Engineering.</p>
      </footer>
      
      <style>{`
        .nav-links { display: flex; gap: 24px; }
        .nav-link { font-size: 14px; font-weight: 500; color: var(--secondary); cursor: pointer; padding: 8px 0; }
        .nav-link:hover { color: var(--primary); }
        .nav-link.active { color: var(--primary); border-bottom: 2px solid var(--primary); }
        
        .upload-dropzone {
          border: 2px dashed var(--outline-variant);
          border-radius: var(--radius-md);
          padding: 48px 24px;
          text-align: center;
          cursor: pointer;
          background-color: var(--surface-bright);
          transition: all 0.2s;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
        }
        .upload-dropzone:hover {
          border-color: var(--tertiary);
          background-color: #f0fdf4;
        }
        
        .max-w-3xl { max-width: 48rem; }
        .max-w-4xl { max-width: 56rem; }
        .mx-auto { margin-left: auto; margin-right: auto; }
        
        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
        .animate-spin { animation: spin 1s linear infinite; }

        .optimization-layout {
           display: grid;
           grid-template-columns: 1fr;
           gap: 24px;
        }
        @media (min-width: 1024px) {
           .optimization-layout {
              grid-template-columns: 2fr 1fr;
           }
        }


        .suggestion-item {
           border: 1px solid var(--outline);
           border-radius: 6px;
           padding: 12px;
        }
        .suggestion-section {
           font-family: var(--font-mono);
           font-size: 11px;
           color: var(--secondary);
           margin-bottom: 8px;
           text-transform: uppercase;
        }
        .suggestion-diff {
           font-size: 13px;
           font-family: var(--font-body);
        }
        .diff-old {
           color: #be123c;
           background-color: #fff1f2;
           padding: 6px 8px;
           border-radius: 4px;
           margin-bottom: 4px;
           text-decoration: line-through;
        }
        .diff-new {
           color: #15803d;
           background-color: #f0fdf4;
           padding: 6px 8px;
           border-radius: 4px;
        }
        
        .footer-link {
           cursor: pointer;
           transition: color 0.2s;
        }
        .footer-link:hover {
           color: var(--primary);
           text-decoration: underline;
        }
      `}</style>
    </div>
  );
}

export default App;
