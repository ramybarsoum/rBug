'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, CSSProperties, FormEvent } from 'react';
import type { BugReportBody, BugReportResult, BugAppClientConfig } from '../server/index.js';
import { captureScreenshot, fileToBase64, normalizeImage } from './screenshot.js';

export interface ReportBugButtonProps {
  endpoint?: string;
  label?: string;
  className?: string;
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  credentials?: RequestCredentials;
  onSubmitted?: (result: BugReportResult) => void;
}

const fallback: BugAppClientConfig = { tiers: ['P0', 'P1', 'P2', 'P3'], areas: [], draft: false };
const maxScreenshots = 5;
const maxLength = 10_000;

const panel: CSSProperties = {
  color: 'var(--bug-app-fg, #202124)',
  background: 'var(--bug-app-bg, #fff)',
  border: '1px solid var(--bug-app-border, #c9cdd2)',
  borderRadius: 'var(--bug-app-radius, 8px)',
  padding: '1rem',
  width: 'min(30rem, calc(100% - 2rem))',
  maxHeight: 'calc(100% - 2rem)',
  boxSizing: 'border-box',
  zIndex: 1,
};
const backdrop: CSSProperties = {
  position: 'fixed', inset: 0, background: 'var(--bug-app-backdrop, #0007)',
};
const field: CSSProperties = { display: 'grid', gap: '0.25rem', minWidth: 0 };
const control: CSSProperties = {
  color: 'inherit', background: 'inherit', font: 'inherit', padding: '0.4rem',
  border: '1px solid var(--bug-app-border, #c9cdd2)',
  borderRadius: 'var(--bug-app-radius, 8px)',
};
const actions: CSSProperties = { display: 'flex', gap: '0.5rem', flexWrap: 'wrap' };

type RequestReport = (path?: string, body?: object, signal?: AbortSignal) => Promise<Response>;

interface ReportSession {
  screenshot?: File;
  config: Promise<BugAppClientConfig>;
  draft: Promise<string | null>;
  request: RequestReport;
  controller: AbortController;
}

export function ReportBugButton({
  endpoint = '/api/bug-report', label = 'Report bug', className, headers,
  credentials = 'same-origin', onSubmitted,
}: ReportBugButtonProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const opening = useRef(false);
  const active = useRef<AbortController | null>(null);
  const [session, setSession] = useState<ReportSession | null>(null);

  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);

  async function open() {
    if (opening.current || active.current) return;
    opening.current = true;
    const controller = new AbortController();
    active.current = controller;
    const screenshot = await captureScreenshot().catch(() => undefined);
    opening.current = false;
    if (controller.signal.aborted) return;

    const request: RequestReport = async (path = '', body, signal) => {
      const requestHeaders = new Headers(await headers?.());
      if (body) requestHeaders.set('Content-Type', 'application/json');
      return fetch(endpoint.replace(/\/+$/, '') + path, {
        method: body ? 'POST' : 'GET',
        headers: requestHeaders,
        credentials,
        body: body ? JSON.stringify(body) : undefined,
        signal,
      });
    };
    const config = request('/config', undefined, controller.signal)
      .then(async (response): Promise<BugAppClientConfig> =>
        response.ok ? await response.json() : fallback,
      )
      .catch(() => fallback);
    const draft = config.then(async (settings): Promise<string | null> => {
      if (!settings.draft || !screenshot || controller.signal.aborted) return null;
      const response = await request(
        '/draft', { screenshot: await fileToBase64(screenshot) }, controller.signal,
      );
      if (!response.ok) return null;
      const { description } = await response.json();
      return typeof description === 'string' ? description.slice(0, maxLength) : null;
    }).catch(() => null);
    setSession({ screenshot, config, draft, request, controller });
  }

  function close() {
    active.current?.abort();
    active.current = null;
    setSession(null);
    trigger.current?.focus();
  }

  return (
    <>
      <button ref={trigger} type="button" className={className} onClick={open}>{label}</button>
      {session && <ReportDialog session={session} close={close} onSubmitted={onSubmitted} />}
    </>
  );
}

function Thumbnail({ file, remove }: { file: File; remove: () => void }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);

  return (
    <div style={field}>
      {url && <img src={url} alt={file.name} style={{ width: 88, height: 64, objectFit: 'contain' }} />}
      <button type="button" aria-label={`Remove ${file.name}`} onClick={remove}>Remove</button>
    </div>
  );
}

function ReportDialog({ session, close, onSubmitted }: {
  session: ReportSession;
  close: () => void;
  onSubmitted: ReportBugButtonProps['onSubmitted'];
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [config, setConfig] = useState(fallback);
  const [tier, setTier] = useState<BugReportBody['tier']>('P2');
  const [area, setArea] = useState('');
  const [description, setDescription] = useState('');
  const [expected, setExpected] = useState('');
  const nextShotId = useRef(1);
  const [shots, setShots] = useState(() =>
    session.screenshot ? [{ id: 0, file: session.screenshot }] : [],
  );
  const addingFiles = useRef(false);
  const [adding, setAdding] = useState(false);
  const [attachmentMessage, setAttachmentMessage] = useState('');
  const [drafting, setDrafting] = useState(false);
  const sendingReport = useRef(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<BugReportResult | null>(null);

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    title.current?.focus();
    return () => {
      node?.close();
    };
  }, []);

  useEffect(() => {
    if (result) title.current?.focus();
  }, [result]);

  useEffect(() => {
    let mounted = true;
    void session.config.then((settings) => {
      if (!mounted) return;
      setConfig(settings);
      setTier((value) => settings.tiers.includes(value) ? value : settings.tiers[0] ?? 'P2');
      setArea(settings.areas[0] ?? '');
      setDrafting(settings.draft && !!session.screenshot);
    });
    void session.draft.then((draft) => {
      if (!mounted) return;
      setDrafting(false);
      if (draft) setDescription((value) => value || draft);
    });
    return () => { mounted = false; };
  }, [session]);

  function closeDialog() {
    dialog.current?.close();
    close();
  }

  async function addScreenshots(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    if (!files.length || addingFiles.current) return;

    const slots = maxScreenshots - shots.length;
    const limitMessage = 'You can attach up to 5 screenshots.';
    setAttachmentMessage(files.length >= slots ? limitMessage : '');
    if (slots === 0) return;

    addingFiles.current = true;
    setAdding(true);
    const results = await Promise.allSettled(files.slice(0, slots).map(normalizeImage));
    if (session.controller.signal.aborted) return;
    const added = results.flatMap((outcome) =>
      outcome.status === 'fulfilled' ? [{ id: nextShotId.current++, file: outcome.value }] : [],
    );
    setShots((current) => [...current, ...added]);
    const failure = results.find((outcome) => outcome.status === 'rejected');
    if (failure) {
      const reason = failure.reason instanceof Error && !(failure.reason instanceof DOMException)
        ? failure.reason.message : 'Could not read screenshot.';
      setAttachmentMessage(files.length > slots ? `${reason} ${limitMessage}` : reason);
    }
    addingFiles.current = false;
    setAdding(false);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (description.trim().length < 10 || sendingReport.current || addingFiles.current) return;
    sendingReport.current = true;
    setSending(true);
    setError('');
    let submitted: BugReportResult | null = null;
    try {
      const settings = await session.config;
      if (session.controller.signal.aborted) return;
      const body: BugReportBody = {
        tier: settings.tiers.includes(tier) ? tier : settings.tiers[0] ?? tier,
        area: settings.areas.includes(area) ? area : settings.areas[0],
        what_happened: description,
        expected_behavior: expected || undefined,
        current_url: location.href,
        user_agent: navigator.userAgent,
        screenshots: await Promise.all(shots.map(async ({ file }) => ({
          base64: await fileToBase64(file),
          filename: file.name,
          mime: file.type,
        }))),
      };
      if (session.controller.signal.aborted) return;
      const response = await session.request('', body);
      const data: BugReportResult | null = await response.json().catch(() => null);
      if (response.status !== 201 || !data) {
        if (!session.controller.signal.aborted) {
          setError(typeof data?.error === 'string' ? data.error : 'Could not send report. Try again.');
        }
        return;
      }
      submitted = data;
      if (!session.controller.signal.aborted) {
        setResult(data);
        setShots([]);
      }
    } catch {
      if (!session.controller.signal.aborted) {
        setError('Could not send report. Try again.');
      }
    } finally {
      sendingReport.current = false;
      if (!session.controller.signal.aborted) setSending(false);
    }
    if (submitted) onSubmitted?.(submitted);
  }

  return (
    <dialog
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-bug-app-overlay=""
      style={{ ...panel, padding: 0, border: 0, background: 'transparent', overflow: 'visible' }}
      onCancel={(event) => { event.preventDefault(); closeDialog(); }}
    >
      <div data-bug-app-overlay="" aria-hidden="true" style={backdrop} />
      <div style={{ ...panel, width: '100%', maxHeight: 'calc(100dvh - 2rem)', overflow: 'auto', position: 'relative' }}>
        <h2 id={titleId} ref={title} tabIndex={-1} style={{ margin: '0 0 0.75rem' }}>
          {result ? 'Report sent' : 'Report bug'}
        </h2>
        {result ? (
          <>
            {result.linear_issue_id && (
              <p>
                {result.linear_issue_url
                  ? <a href={result.linear_issue_url} target="_blank" rel="noopener noreferrer">{result.linear_issue_id}</a>
                  : result.linear_issue_id}
              </p>
            )}
            {result.partial_error && <p>{result.partial_error}</p>}
            <button type="button" onClick={closeDialog}>Close</button>
          </>
        ) : (
          <form onSubmit={submit} style={{ display: 'grid', gap: '0.75rem' }}>
            <label style={field}>
              Severity
              <select style={control} value={tier} onChange={(event) => setTier(event.target.value as BugReportBody['tier'])}>
                {config.tiers.map((option) => <option key={option}>{option}</option>)}
              </select>
            </label>
            {!!config.areas.length && (
              <label style={field}>
                Area
                <select style={control} value={area} onChange={(event) => setArea(event.target.value)}>
                  {config.areas.map((option) => <option key={option}>{option}</option>)}
                </select>
              </label>
            )}
            <label style={field}>
              What happened
              <textarea style={control} required minLength={10} maxLength={maxLength} rows={4}
                value={description} onChange={(event) => setDescription(event.target.value)} />
            </label>
            {drafting && <small role="status">Drafting from screenshot</small>}
            <label style={field}>
              What did you expect?
              <textarea style={control} maxLength={maxLength} rows={2}
                value={expected} onChange={(event) => setExpected(event.target.value)} />
            </label>
            {!!shots.length && (
              <div style={actions}>
                {shots.map(({ id, file }) => (
                  <Thumbnail key={id} file={file} remove={() => {
                    setShots((current) => current.filter((shot) => shot.id !== id));
                    setAttachmentMessage('');
                  }} />
                ))}
              </div>
            )}
            <label style={field}>
              Add screenshot
              <input type="file" accept="image/png,image/jpeg,image/webp" multiple disabled={adding}
                onChange={addScreenshots} />
            </label>
            {attachmentMessage && <small role="status">{attachmentMessage}</small>}
            {error && <div role="alert">{error}</div>}
            <div style={actions}>
              <button type="submit" disabled={description.trim().length < 10 || sending || adding}
                style={{ borderColor: 'var(--bug-app-accent, #2459a6)' }}>
                {sending ? 'Sending' : 'Send report'}
              </button>
              <button type="button" onClick={closeDialog}>Cancel</button>
            </div>
          </form>
        )}
      </div>
    </dialog>
  );
}
