'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, CSSProperties, FormEvent, MouseEventHandler, ReactNode } from 'react';
import { createRBugClient, RBugRequestError, type BugReportBody, type BugReportResult, type BugAppClientConfig, type MatchCandidate } from '../client/index.js';
import { startEvidence, type EvidenceCapture } from '../client/evidence.js';
import type { Evidence } from '../server/evidence.js';
import type { createScreenshotEditor } from '../client/screenshot.js';
import {
  CaptureFailed, captureScreenshotWithStats, createAttachments, fileToBase64, type CaptureStats, type Rect,
} from '../client/screenshot.js';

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
  /** How the auto-capture went (time, path, tries), sent with the report to measure it. */
  captureStats?: CaptureStats;
  /** What happened before the report opened. Present only when the steps module is on. */
  evidence?: Evidence;
  /** Called after a report is sent, to start the next trail from nothing. */
  clearEvidence: () => void;
  config: Promise<BugAppClientConfig>;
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
    // A failed capture still reports how long it took (marked failed), so slow phones show up.
    const captured = autoCapture
      ? await captureScreenshotWithStats().catch((err: unknown) =>
          err instanceof CaptureFailed ? { file: undefined, stats: err.stats } : undefined)
      : undefined;
    const screenshot = captured?.file;
    opening.current = false;
    if (controller.signal.aborted) return;

    const client = createRBugClient({ endpoint, headers, credentials });
    const config = client.getConfig(controller.signal).catch(() => fallback);
    setSession({
      screenshot, captureStats: captured?.stats, evidence, config, client, controller,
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

function ScreenshotEditor({ editor, confirm, remove, onCancel }: {
  editor: ReturnType<typeof createScreenshotEditor>;
  /** Attaches the edited image. Nothing is attached before this runs. */
  confirm: () => Promise<void>;
  remove: () => void;
  onCancel: () => void;
}) {
  const file = editor.original;
  const [url, setUrl] = useState('');
  const [mode, setMode] = useState<'crop' | 'redact'>('redact');
  const [drag, setDrag] = useState<{ from: { x: number; y: number }; to: { x: number; y: number } } | null>(null);
  const [, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const image = useRef<HTMLImageElement>(null);

  useEffect(() => {
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);

  const point = (event: React.PointerEvent) => {
    const el = image.current;
    if (!el) return { x: 0, y: 0 };
    const box = el.getBoundingClientRect();
    const scale = el.naturalWidth / Math.max(1, box.width);
    const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));
    return {
      x: clamp((event.clientX - box.left) * scale, el.naturalWidth),
      y: clamp((event.clientY - box.top) * scale, el.naturalHeight),
    };
  };
  const rectOf = (a: { x: number; y: number }, b: { x: number; y: number }): Rect => ({
    x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y),
  });
  const natural = { width: image.current?.naturalWidth || 1, height: image.current?.naturalHeight || 1 };
  const place = (rect: Rect): CSSProperties => ({
    position: 'absolute',
    left: `${(rect.x / natural.width) * 100}%`, top: `${(rect.y / natural.height) * 100}%`,
    width: `${(rect.width / natural.width) * 100}%`, height: `${(rect.height / natural.height) * 100}%`,
    boxSizing: 'border-box', pointerEvents: 'none',
  });

  function finishDrag() {
    if (!drag) return;
    const rect = rectOf(drag.from, drag.to);
    setDrag(null);
    if (rect.width < 4 || rect.height < 4) return;
    if (mode === 'crop') editor.setCrop(rect);
    else editor.addRedaction(rect);
    refresh((n) => n + 1);
  }

  async function done() {
    setBusy(true);
    setProblem('');
    try {
      await confirm();
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : 'Could not prepare screenshot.');
      setBusy(false);
    }
  }

  const edits = editor.edits;
  return (
    <div data-rbug-slot="form" style={{ display: 'grid', gap: '0.75rem' }}>
      <p style={{ margin: 0 }}>
        Cut anything private out of this screenshot before it is attached. Crop to the part that matters, and
        draw black boxes over names, ids and other details. Only the edited image is sent.
      </p>
      <div style={actions}>
        <button type="button" style={button} aria-pressed={mode === 'crop'} onClick={() => setMode('crop')}
          data-rbug-slot="secondary">Crop</button>
        <button type="button" style={button} aria-pressed={mode === 'redact'} onClick={() => setMode('redact')}
          data-rbug-slot="secondary">Redact</button>
        <button type="button" style={button} data-rbug-slot="secondary" disabled={!edits.redact?.length}
          onClick={() => { editor.undoRedaction(); refresh((n) => n + 1); }}>Undo box</button>
        <button type="button" style={button} data-rbug-slot="secondary" disabled={!edits.crop && !edits.redact?.length}
          onClick={() => { editor.reset(); refresh((n) => n + 1); }}>Reset</button>
      </div>
      <small>{mode === 'crop' ? 'Drag to choose the area to keep.' : 'Drag to draw a black box. Add as many as you need.'}</small>
      <div
        style={{ position: 'relative', touchAction: 'none', cursor: 'crosshair', userSelect: 'none', lineHeight: 0 }}
        onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); const p = point(event); setDrag({ from: p, to: p }); }}
        onPointerMove={(event) => { if (drag) setDrag({ from: drag.from, to: point(event) }); }}
        onPointerUp={finishDrag}
        onPointerCancel={() => setDrag(null)}
      >
        {url && <img ref={image} src={url} alt="Captured screenshot" draggable={false} onLoad={() => refresh((n) => n + 1)}
          style={{ display: 'block', maxWidth: '100%', maxHeight: '50dvh', margin: '0 auto' }} />}
        {edits.redact?.map((rect, index) => <div key={index} style={{ ...place(rect), background: '#000' }} />)}
        {edits.crop && <div style={{ ...place(edits.crop), outline: '2px dashed #2459a6', boxShadow: '0 0 0 9999px #0006' }} />}
        {drag && <div style={{ ...place(rectOf(drag.from, drag.to)), background: mode === 'redact' ? '#000a' : 'transparent', outline: '2px dashed #2459a6' }} />}
      </div>
      {problem && <div role="alert">{problem}</div>}
      <div style={actions}>
        <button type="button" data-rbug-slot="submit" style={{ ...button, borderColor: 'var(--rbug-accent, var(--bug-app-accent, #2459a6))' }}
          disabled={busy} onClick={() => { void done(); }}>{busy ? 'Preparing' : 'Done'}</button>
        <button type="button" data-rbug-slot="secondary" style={button} disabled={busy}
          onClick={remove}>Remove screenshot</button>
        <button type="button" data-rbug-slot="secondary" style={button} disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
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
  // Every image, captured or picked, waits for its crop and redact step. Only edited images are ever
  // attached, uploaded or drafted from, and only after the person confirms them.
  const [attachments] = useState(() => {
    const list = createAttachments({
      client: session.client,
      signal: session.controller.signal,
      draft: async () => (await session.config).draft,
    });
    if (session.screenshot) list.addCaptured(session.screenshot);
    return list;
  });
  const [, rerender] = useState(0);
  const refreshAttachments = () => rerender((n) => n + 1);
  const shots = attachments.attached;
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
  // Follow-up screenshots go through the same crop and redact step. A draft is never requested for them.
  const [followUpFiles] = useState(() => createAttachments({ draft: false }));
  const followUpShots = followUpFiles.attached;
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
    });
    return () => { mounted = false; };
  }, [session]);

  async function confirmScreenshot() {
    const { draft } = await attachments.confirm();
    refreshAttachments();
    setDrafting(true);
    void draft.then((text) => {
      if (session.controller.signal.aborted) return;
      setDrafting(false);
      if (text) setDescription((value) => value || text.slice(0, maxLength));
    });
  }

  function closeDialog() {
    dialog.current?.close();
    close();
  }

  async function addScreenshots(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    if (!files.length || addingFiles.current) return;
    addingFiles.current = true;
    setAdding(true);
    const message = await attachments.addPicked(files);
    if (session.controller.signal.aborted) return;
    setAttachmentMessage(message);
    refreshAttachments();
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
        ...(session.captureStats ? { capture: session.captureStats } : {}),
      };
      if (session.controller.signal.aborted) return;
      const data = await session.client.submit(body);
      submitted = data;
      if (!session.controller.signal.aborted) {
        session.clearEvidence();
        setResult(data);
        setSimilar([]);
        attachments.clear();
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
    const message = await followUpFiles.addPicked(files);
    if (session.controller.signal.aborted) return;
    setFollowUpError(message);
    refreshAttachments();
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
        screenshots: await Promise.all(followUpShots.map(async ({ file }) => ({
          base64: await fileToBase64(file), filename: file.name, mime: file.type,
        }))),
      }, session.controller.signal);
      if (session.controller.signal.aborted) return;
      setFollowUpState('sent');
      setFollowUp('');
      followUpFiles.clear();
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
              followUpState === 'sent' ? <p role="status">Details added.</p> : followUpFiles.editor ? (
                <ScreenshotEditor
                  key={`f${followUpFiles.attached.length}:${followUpFiles.waiting}`}
                  editor={followUpFiles.editor}
                  confirm={async () => { await followUpFiles.confirm(); refreshAttachments(); }}
                  remove={() => { followUpFiles.remove(); refreshAttachments(); }}
                  onCancel={() => { while (followUpFiles.editor) followUpFiles.remove(); refreshAttachments(); }}
                />
              ) : (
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
        ) : attachments.editor ? (
          <ScreenshotEditor
            key={`r${attachments.attached.length}:${attachments.waiting}`}
            editor={attachments.editor}
            confirm={confirmScreenshot}
            remove={() => { attachments.remove(); refreshAttachments(); }}
            onCancel={closeDialog}
          />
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
                    attachments.removeAttached(id);
                    refreshAttachments();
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
