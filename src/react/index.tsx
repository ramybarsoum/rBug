'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, CSSProperties, FormEvent, MouseEventHandler, ReactNode } from 'react';
import { createRBugClient, RBugRequestError, type BugReportBody, type BugReportResult, type BugAppClientConfig, type MatchCandidate } from '../client/index.js';
import { startEvidence, type EvidenceCapture } from '../client/evidence.js';
import type { Evidence } from '../server/evidence.js';
import { captureScreenshot, fileToBase64, normalizeImage } from './screenshot.js';

export interface ReportBugTriggerProps {
  /** Marks the trigger so its own click is never listed as a step. Spread it onto your button. */
  'data-rbug-trigger': '';
  onClick: MouseEventHandler<HTMLElement>;
  'aria-haspopup': 'dialog';
  'aria-expanded': boolean;
}

export interface ReportBugButtonProps {
  endpoint?: string;
  label?: string;
  className?: string;
  dialogClassName?: string;
  renderTrigger?: (props: ReportBugTriggerProps) => ReactNode;
  autoCapture?: boolean;
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  credentials?: RequestCredentials;
  onSubmitted?: (result: BugReportResult) => void;
}

const fallback: BugAppClientConfig = {
  tiers: ['P0', 'P1', 'P2', 'P3'],
  areas: [],
  draft: false,
  features: { steps: false, duplicates: false, followUps: false, linearSync: false },
};
const maxScreenshots = 5;
const maxLength = 10_000;

const color = 'var(--rbug-fg, var(--bug-app-fg, light-dark(#202124, #f3f4f6)))';
const surface = 'var(--rbug-bg, var(--bug-app-bg, light-dark(#fff, #17191d)))';
const border = '1px solid var(--rbug-border, var(--bug-app-border, light-dark(#c9cdd2, #565b65)))';
const radius = 'var(--rbug-radius, var(--bug-app-radius, 8px))';
const panel: CSSProperties = {
  color, background: surface, border, borderRadius: radius,
  colorScheme: 'var(--rbug-color-scheme, light dark)', fontFamily: 'inherit',
  padding: 'var(--rbug-padding, 1rem)',
  width: 'min(var(--rbug-width, 30rem), calc(100% - 2rem))',
  maxHeight: 'calc(100% - 2rem)',
  boxSizing: 'border-box',
  zIndex: 1,
};
const backdrop: CSSProperties = {
  position: 'fixed', inset: 0, background: 'var(--rbug-backdrop, var(--bug-app-backdrop, #0007))',
};
const field: CSSProperties = { display: 'grid', gap: '0.25rem', minWidth: 0 };
const control: CSSProperties = {
  color: 'inherit', background: 'inherit', font: 'inherit', padding: '0.4rem',
  border, borderRadius: radius,
};
const actions: CSSProperties = { display: 'flex', gap: '0.5rem', flexWrap: 'wrap' };
const button: CSSProperties = {
  ...control, cursor: 'pointer', paddingInline: '0.75rem',
};

interface ReportSession {
  screenshot?: File;
  /** What happened before the report opened. Present only when the steps module is on. */
  evidence?: Evidence;
  /** Called after a report is sent, to start the next trail from nothing. */
  clearEvidence: () => void;
  config: Promise<BugAppClientConfig>;
  draft: Promise<string | null>;
  client: ReturnType<typeof createRBugClient>;
  controller: AbortController;
}

export function ReportBugButton({
  endpoint = '/api/bug-report', label = 'Report bug', className, headers,
  credentials = 'same-origin', onSubmitted, renderTrigger, dialogClassName, autoCapture = true,
}: ReportBugButtonProps) {
  const trigger = useRef<HTMLElement | null>(null);
  const opening = useRef(false);
  const active = useRef<AbortController | null>(null);
  const [session, setSession] = useState<ReportSession | null>(null);

  const capture = useRef<EvidenceCapture | null>(null);

  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);

  // Record only when the server has the steps module on. Stops and restores fetch and XHR on unmount.
  useEffect(() => {
    let cancelled = false;
    const client = createRBugClient({ endpoint, headers, credentials });
    void client.getConfig().then((settings) => {
      if (cancelled || !settings.features?.steps) return;
      capture.current = startEvidence({ ...settings.features.steps, ignorePath: endpoint });
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      capture.current?.stop();
      capture.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint]);

  async function open(triggerElement: HTMLElement) {
    if (opening.current || active.current) return;
    opening.current = true;
    trigger.current = triggerElement;
    // Freeze the trail before anything else runs, so the screenshot's own requests are not in it.
    capture.current?.markOpened(triggerElement);
    const evidence = capture.current?.snapshot();
    const controller = new AbortController();
    active.current = controller;
    const screenshot = autoCapture ? await captureScreenshot().catch(() => undefined) : undefined;
    opening.current = false;
    if (controller.signal.aborted) return;

    const client = createRBugClient({ endpoint, headers, credentials });
    const config = client.getConfig(controller.signal).catch(() => fallback);
    const draft = config.then(async (settings): Promise<string | null> => {
      if (!settings.draft || !screenshot || controller.signal.aborted) return null;
      const description = await client.draft({
        base64: await fileToBase64(screenshot),
        filename: screenshot.name,
        mime: screenshot.type,
      }, controller.signal);
      return description?.slice(0, maxLength) ?? null;
    }).catch(() => null);
    setSession({
      screenshot, evidence, config, draft, client, controller,
      clearEvidence: () => capture.current?.clear(),
    });
  }

  function close() {
    active.current?.abort();
    active.current = null;
    setSession(null);
    trigger.current?.focus();
  }

  const triggerProps: ReportBugTriggerProps = {
    'data-rbug-trigger': '',
    onClick: (event) => { void open(event.currentTarget); },
    'aria-haspopup': 'dialog',
    'aria-expanded': !!session,
  };

  return (
    <>
      {renderTrigger
        ? renderTrigger(triggerProps)
        : <button type="button" className={className} {...triggerProps}>{label}</button>}
      {session && <ReportDialog session={session} close={close} onSubmitted={onSubmitted} className={dialogClassName} />}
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
    <div style={field} data-rbug-slot="attachment">
      {url && <img src={url} alt={file.name} style={{ width: 88, height: 64, objectFit: 'contain' }} />}
      <button type="button" aria-label={`Remove ${file.name}`} onClick={remove} style={button}>Remove</button>
    </div>
  );
}

function ReportDialog({ session, close, onSubmitted, className }: {
  session: ReportSession;
  close: () => void;
  onSubmitted: ReportBugButtonProps['onSubmitted'];
  className?: string;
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
  const [similar, setSimilar] = useState<MatchCandidate[]>([]);
  const checkedSimilar = useRef(false);
  const [followUp, setFollowUp] = useState('');
  const [followUpShots, setFollowUpShots] = useState<File[]>([]);
  const [followUpState, setFollowUpState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [followUpError, setFollowUpError] = useState('');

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
      setConfig({ ...fallback, ...settings, features: { ...fallback.features, ...settings.features } });
      setTier((value) => settings.tiers.includes(value) ? value : settings.tiers[0] ?? 'P2');
      setArea(settings.areas?.[0] ?? '');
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
    if (config.features.duplicates && !checkedSimilar.current) {
      sendingReport.current = true;
      setSending(true);
      let found: MatchCandidate[] = [];
      try {
        found = await session.client.matches({ route: location.pathname, description: description.trim() }, session.controller.signal);
      } catch {
        // Matching is a convenience. Never block a report on it.
      }
      sendingReport.current = false;
      if (session.controller.signal.aborted) return;
      setSending(false);
      checkedSimilar.current = true;
      if (found.length > 0) {
        setSimilar(found);
        return;
      }
    }
    await send();
  }

  async function send(duplicateOf?: string) {
    if (sendingReport.current) return;
    sendingReport.current = true;
    setSending(true);
    setError('');
    let submitted: BugReportResult | null = null;
    try {
      const settings = await session.config;
      if (session.controller.signal.aborted) return;
      const body: BugReportBody = {
        tier: settings.tiers.includes(tier) ? tier : settings.tiers[0] ?? tier,
        ...(settings.areas?.length ? { area: settings.areas.includes(area) ? area : settings.areas[0] } : {}),
        what_happened: description,
        expected_behavior: expected || undefined,
        current_url: location.href,
        user_agent: navigator.userAgent,
        screenshots: await Promise.all(shots.map(async ({ file }) => ({
          base64: await fileToBase64(file),
          filename: file.name,
          mime: file.type,
        }))),
        ...(settings.features?.steps && session.evidence ? { evidence: session.evidence } : {}),
        ...(duplicateOf ? { duplicate_of: duplicateOf } : {}),
      };
      if (session.controller.signal.aborted) return;
      const data = await session.client.submit(body);
      submitted = data;
      if (!session.controller.signal.aborted) {
        session.clearEvidence();
        setResult(data);
        setSimilar([]);
        setShots([]);
      }
    } catch (cause) {
      if (!session.controller.signal.aborted) {
        setError(cause instanceof RBugRequestError
          ? cause.message : 'Could not send report. Try again.');
      }
    } finally {
      sendingReport.current = false;
      if (!session.controller.signal.aborted) setSending(false);
    }
    if (submitted) onSubmitted?.(submitted);
  }

  async function addFollowUpShots(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    const results = await Promise.allSettled(files.slice(0, maxScreenshots - followUpShots.length).map(normalizeImage));
    if (session.controller.signal.aborted) return;
    setFollowUpShots((current) => [
      ...current,
      ...results.flatMap((outcome) => outcome.status === 'fulfilled' ? [outcome.value] : []),
    ]);
  }

  async function sendFollowUp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!result?.linear_issue_id || followUp.trim().length < 3 || followUpState === 'sending') return;
    setFollowUpState('sending');
    setFollowUpError('');
    try {
      await session.client.followUp({
        issue: result.linear_issue_id,
        detail: followUp,
        screenshots: await Promise.all(followUpShots.map(async (file) => ({
          base64: await fileToBase64(file), filename: file.name, mime: file.type,
        }))),
      }, session.controller.signal);
      if (session.controller.signal.aborted) return;
      setFollowUpState('sent');
      setFollowUp('');
      setFollowUpShots([]);
    } catch (cause) {
      if (session.controller.signal.aborted) return;
      setFollowUpState('idle');
      setFollowUpError(cause instanceof RBugRequestError ? cause.message : 'Could not send details. Try again.');
    }
  }

  return (
    <dialog
      ref={dialog}
      className={className}
      data-rbug-slot="dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-rbug-overlay=""
      style={{ ...panel, padding: 0, border: 0, background: 'transparent', overflow: 'visible' }}
      onCancel={(event) => { event.preventDefault(); closeDialog(); }}
    >
      <div data-rbug-overlay="" data-rbug-slot="backdrop" aria-hidden="true" style={backdrop} />
      <div data-rbug-slot="panel" style={{ ...panel, width: '100%', maxHeight: 'calc(100dvh - 2rem)', overflow: 'auto', position: 'relative' }}>
        <h2 data-rbug-slot="title" id={titleId} ref={title} tabIndex={-1} style={{ margin: '0 0 0.75rem' }}>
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
            {result.joined_existing && <p>Added to the existing report.</p>}
            {result.partial_error && <p>{result.partial_error}</p>}
            {config.features.followUps && result.linear_issue_id && !result.joined_existing && (
              followUpState === 'sent' ? <p role="status">Details added.</p> : (
                <form data-rbug-slot="form" onSubmit={sendFollowUp} style={{ display: 'grid', gap: '0.5rem', marginBottom: '0.75rem' }}>
                  <label data-rbug-slot="field" style={field}>
                    Add more detail
                    <textarea style={control} maxLength={maxLength} rows={3}
                      value={followUp} onChange={(event) => setFollowUp(event.target.value)} />
                  </label>
                  <label data-rbug-slot="field" style={field}>
                    Add screenshot
                    <input type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={addFollowUpShots} />
                  </label>
                  {!!followUpShots.length && <small>{followUpShots.length} attached</small>}
                  {followUpError && <div role="alert">{followUpError}</div>}
                  <div style={actions}>
                    <button type="submit" data-rbug-slot="submit" style={button}
                      disabled={followUp.trim().length < 3 || followUpState === 'sending'}>
                      {followUpState === 'sending' ? 'Sending' : 'Send details'}
                    </button>
                  </div>
                </form>
              )
            )}
            <button type="button" data-rbug-slot="secondary" style={button} onClick={closeDialog}>Close</button>
          </>
        ) : similar.length > 0 ? (
          <div data-rbug-slot="form" style={{ display: 'grid', gap: '0.75rem' }}>
            <p style={{ margin: 0 }}>These open reports look similar. Is yours the same problem?</p>
            {similar.map((match) => (
              <div key={match.id} data-rbug-slot="field" style={field}>
                {match.url
                  ? <a href={match.url} target="_blank" rel="noopener noreferrer">{match.identifier}</a>
                  : <span>{match.identifier}</span>}
                <span>{match.title}</span>
                {match.summary && <small>{match.summary}</small>}
                <small>{match.state}</small>
                {match.joinable && (
                  <button type="button" style={button} disabled={sending} onClick={() => { void send(match.id); }}>
                    Same problem
                  </button>
                )}
              </div>
            ))}
            {error && <div role="alert">{error}</div>}
            <div style={actions}>
              <button type="button" data-rbug-slot="submit" style={button} disabled={sending} onClick={() => { void send(); }}>
                {sending ? 'Sending' : 'None of these, send new report'}
              </button>
              <button type="button" data-rbug-slot="secondary" style={button} onClick={closeDialog}>Cancel</button>
            </div>
          </div>
        ) : (
          <form data-rbug-slot="form" onSubmit={submit} style={{ display: 'grid', gap: '0.75rem' }}>
            <label data-rbug-slot="field" style={field}>
              Severity
              <select style={control} value={tier} onChange={(event) => setTier(event.target.value as BugReportBody['tier'])}>
                {config.tiers.map((option) => <option key={option}>{option}</option>)}
              </select>
            </label>
            {!!config.areas.length && (
              <label data-rbug-slot="field" style={field}>
                Area
                <select style={control} value={area} onChange={(event) => setArea(event.target.value)}>
                  {config.areas.map((option) => <option key={option}>{option}</option>)}
                </select>
              </label>
            )}
            <label data-rbug-slot="field" style={field}>
              What happened
              <textarea style={control} required minLength={10} maxLength={maxLength} rows={4}
                value={description} onChange={(event) => setDescription(event.target.value)} />
            </label>
            {drafting && <small role="status">Drafting from screenshot</small>}
            <label data-rbug-slot="field" style={field}>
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
            <label data-rbug-slot="field" style={field}>
              Add screenshot
              <input type="file" accept="image/png,image/jpeg,image/webp" multiple disabled={adding}
                onChange={addScreenshots} />
            </label>
            {attachmentMessage && <small role="status">{attachmentMessage}</small>}
            {error && <div role="alert">{error}</div>}
            <div style={actions}>
              <button type="submit" data-rbug-slot="submit" disabled={description.trim().length < 10 || sending || adding}
                style={{ ...button, borderColor: 'var(--rbug-accent, var(--bug-app-accent, #2459a6))' }}>
                {sending ? 'Sending' : 'Send report'}
              </button>
              <button type="button" data-rbug-slot="secondary" style={button} onClick={closeDialog}>Cancel</button>
            </div>
          </form>
        )}
      </div>
    </dialog>
  );
}
