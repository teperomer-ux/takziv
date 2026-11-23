import { useEffect, useRef, useState } from "react";
import { Check, Clock, Loader2, Plus, RefreshCw, AlertTriangle } from "lucide-react";
import {
  syncBankTransactions,
  BankSyncError,
  connectionState,
  needsBackfill,
  type BankConnection,
  type BankSyncErrorCode,
  type BankSyncResult,
} from "../services/bankSyncService";
import { ConnectCancelledError, useBankSync } from "../hooks/useBankSync";
import { useSettings } from "../hooks/useSettings";
import { INSTITUTIONS, findInstitution, type LoginField } from "../constants/institutions";
import {
  CONNECTION_STATE_LABELS,
  ERROR_MESSAGES,
  QUEUED_LABEL,
  attentionReason,
  loginErrorMessage,
  syncErrorMessage,
} from "../constants/bankSyncMessages";
import type { TransactionSource } from "../types";
import { formatDate } from "../utils/formatDate";

interface Props {
  onClose: () => void;
  /** Open on this screen; omitted = the accounts list when something is connected, else the form. */
  initialView?: "list" | "form" | null;
}

const FIELD_META: Record<LoginField, {
  label: string;
  type: "text" | "password";
  inputMode?: "numeric";
  maxLength?: number;
  autoComplete: string;
}> = {
  userCode: { label: "קוד משתמש", type: "text", autoComplete: "off" },
  username: { label: "שם משתמש", type: "text", autoComplete: "off" },
  id: { label: "תעודת זהות", type: "text", inputMode: "numeric", maxLength: 9, autoComplete: "off" },
  num: { label: "קוד מזהה", type: "text", autoComplete: "off" },
  card6Digits: { label: "6 ספרות אחרונות של הכרטיס", type: "text", inputMode: "numeric", maxLength: 6, autoComplete: "off" },
  password: { label: "סיסמה", type: "password", autoComplete: "new-password" },
};

/** Same palette as the source badges in the expense list. */
const MARK_STYLES: Record<TransactionSource, string> = {
  max: "bg-sky-100 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300",
  isracard: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300",
  cal: "bg-violet-100 text-violet-700 dark:bg-violet-950/40 dark:text-violet-300",
  bank: "bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300",
};

/** YYYY-MM-DD in local time. */
function ymd(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Default range: from the 1st of last month. */
function defaultStartDate(): string {
  const now = new Date();
  return ymd(new Date(now.getFullYear(), now.getMonth() - 1, 1));
}

/** The range the server accepts for a saved connection's start date: up to a year back, not in the future. */
function startDateBounds() {
  const today = new Date();
  const yearAgo = new Date(today.getFullYear() - 1, today.getMonth(), today.getDate() + 1);
  return { min: ymd(yearAgo), max: ymd(today) };
}

function startDateError(err: unknown): string {
  return err instanceof BankSyncError ? syncErrorMessage(err.code, err.details) : ERROR_MESSAGES.INTERNAL_ERROR;
}

/** "23/10/2026 14:05" */
function formatSyncTime(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const inputClass =
  "w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3.5 py-2.5 text-sm text-slate-800 dark:text-slate-200 placeholder:text-slate-300 dark:placeholder:text-slate-600 focus:outline-none focus:ring-2 focus:ring-primary/40";
const labelClass = "text-xs font-medium text-slate-500 dark:text-slate-400 mb-1 block";
const primaryButton =
  "rounded-xl bg-teal-600 text-white px-4 py-2.5 text-sm font-semibold shadow-sm hover:bg-teal-700 transition-colors disabled:opacity-40 disabled:cursor-not-allowed min-h-[44px]";
const secondaryButton =
  "rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 px-4 py-2.5 text-sm font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors min-h-[44px]";

type Phase =
  | { name: "form" }
  /** One-off sync: logging in and fetching, 30-60s. */
  | { name: "loading" }
  /** Connecting, stage 0: another sync is running; this login starts when it ends (cancellable). */
  | { name: "queued" }
  /** Connecting, stage 1: waiting for the bank to accept the login. Nothing is saved yet. */
  | { name: "verifying" }
  /** The bank accepted the login: shown briefly, then the dialog closes while the fetch goes on. */
  | { name: "verified" }
  | { name: "success"; result: BankSyncResult }
  | { name: "error"; message: string };

export default function BankSyncModal({ onClose, initialView = null }: Props) {
  const {
    connections,
    connectionsLoaded,
    syncingId,
    isSyncing,
    isQueued,
    syncNow,
    connect,
    disconnect,
    setStartDate: saveStartDate,
  } = useBankSync();
  const queueAbort = useRef<AbortController | null>(null);
  const { settings, updateSettings } = useSettings();

  // null = decide from data: the accounts list when something is connected.
  const [view, setView] = useState<"list" | "form" | null>(initialView);
  const currentView = view ?? (connections.length > 0 ? "list" : "form");

  const [companyId, setCompanyId] = useState(INSTITUTIONS[0].id);
  const [values, setValues] = useState<Partial<Record<LoginField, string>>>({});
  const [startDate, setStartDate] = useState(defaultStartDate);
  const [remember, setRemember] = useState(true);
  const [phase, setPhase] = useState<Phase>({ name: "form" });
  const [elapsed, setElapsed] = useState(0);

  const institution = findInstitution(companyId) ?? INSTITUTIONS[0];
  const loading = phase.name === "loading" || phase.name === "verifying" || phase.name === "queued";
  const runningLabel = findInstitution(connections.find((c) => c.id === syncingId)?.companyId ?? "")?.label;
  const bounds = startDateBounds();
  const canSubmit =
    institution.fields.every((f) => (values[f] ?? "").trim().length > 0) &&
    startDate >= bounds.min &&
    startDate <= bounds.max;

  // "Login succeeded" stays up for 2 seconds, then the dialog closes; the
  // account now appears under the connected accounts, fetching in the background.
  useEffect(() => {
    if (phase.name !== "verified") return;
    const t = setTimeout(onClose, 2000);
    return () => clearTimeout(t);
  }, [phase.name, onClose]);

  // Seconds counter shown under the spinners; restarts when the queue reaches the login.
  useEffect(() => {
    if (!loading) return;
    setElapsed(0);
    const t = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [loading, phase.name]);

  // Closing the dialog while queued cancels that login (it never started).
  useEffect(() => () => queueAbort.current?.abort(), []);

  // Escape closes the modal, except mid-login (saved-connection syncs keep
  // running in the background, so they don't block closing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !loading) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [loading, onClose]);

  function selectInstitution(id: string) {
    setCompanyId(id);
    setValues({}); // never carry credentials over to another institution
  }

  function openForm(preselect?: string) {
    if (preselect) selectInstitution(preselect);
    else setValues({});
    setPhase({ name: "form" });
    setView("form");
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit || loading) return;

    const credentials: Record<string, string> = {};
    for (const f of institution.fields) credentials[f] = (values[f] ?? "").trim();
    // Credentials live only in this call from here on — wipe them from state.
    setValues({});
    setPhase(remember ? { name: "verifying" } : { name: "loading" });
    // Stay on the form even once the new account shows up in the list.
    setView("form");

    try {
      if (remember) {
        const abort = new AbortController();
        queueAbort.current = abort;
        // Resolves once the bank accepts the login; the same session then
        // fetches the transactions in the background (a notice reports it).
        // If another sync is running, it waits its turn first.
        await connect(companyId, credentials, startDate, {
          signal: abort.signal,
          onQueued: () => setPhase({ name: "queued" }),
          onStart: () => {
            queueAbort.current = null; // past the queue: the login can't be cancelled any more
            setPhase({ name: "verifying" });
          },
        });
        setPhase({ name: "verified" });
        return;
      }
      const result = await syncBankTransactions(companyId, credentials, startDate);
      setPhase({ name: "success", result });
    } catch (err) {
      if (err instanceof ConnectCancelledError) return; // the user cancelled while queued
      const code = err instanceof BankSyncError ? err.code : "INTERNAL_ERROR";
      const details = err instanceof BankSyncError ? err.details : undefined;
      setPhase({
        name: "error",
        // A failed connect saved nothing: say plainly that the login failed, and why.
        message: remember ? loginErrorMessage(code, details) : syncErrorMessage(code, details),
      });
    }
  }

  function cancelQueued() {
    queueAbort.current?.abort();
    queueAbort.current = null;
    setPhase({ name: "form" });
  }

  const title = currentView === "list" ? "חשבונות מחוברים" : "חיבור חשבון בנק / אשראי";

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center px-4">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/40 backdrop-blur-sm"
        onClick={loading ? undefined : onClose}
      />

      <div
        dir="rtl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bank-sync-title"
        className="relative w-full max-w-sm max-h-[85vh] flex flex-col overflow-hidden rounded-2xl bg-white dark:bg-slate-900 shadow-xl border border-slate-200/60 dark:border-slate-700/60"
      >
        {/* Header — stays put while the body scrolls */}
        <div className="shrink-0 px-6 pt-6 pb-4">
          <h2 id="bank-sync-title" className="text-lg font-bold text-slate-800 dark:text-white mb-1">
            {title}
          </h2>
          <p className="text-xs text-slate-400">ייבוא אוטומטי של העסקאות ישירות מהבנק או מחברת האשראי</p>
        </div>

        {/* Body — min-h-0 lets it shrink below its content so it scrolls */}
        <div className="flex-1 min-h-0 overflow-y-auto px-6 pb-6">
          {/* ══ Connected accounts ═══════════════════════════════════ */}
          {currentView === "list" && (
            <div>
              {!connectionsLoaded && (
                <div className="flex justify-center py-6">
                  <Loader2 className="h-6 w-6 animate-spin text-teal-600" />
                </div>
              )}

              <div className="space-y-3">
                {connections.map((c) => (
                  <ConnectionCard
                    key={c.id}
                    connection={c}
                    syncing={isSyncing(c)}
                    queued={isQueued(c)}
                    anotherSyncing={syncingId !== null && syncingId !== c.id}
                    onSync={() => syncNow(c.id)}
                    onUpdateCredentials={() => openForm(c.companyId)}
                    onDisconnect={() => disconnect(c.id)}
                    onSaveStartDate={(date) => saveStartDate(c.id, date)}
                  />
                ))}
              </div>

              {connections.some(isSyncing) && (
                <p className="text-[11px] text-slate-400 mt-3 leading-relaxed">
                  הסנכרון ממשיך ברקע — אפשר לסגור את החלון ולהמשיך לעבוד.
                </p>
              )}

              {/* Auto-sync toggle */}
              <label className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 px-4 py-3 mt-5 cursor-pointer">
                <span>
                  <span className="block text-sm font-medium text-slate-700 dark:text-slate-200">
                    סנכרן אוטומטית בכניסה למערכת
                  </span>
                  <span className="block text-[11px] text-slate-400 mt-0.5">
                    בפתיחת האפליקציה, אם עברו יותר מ-24 שעות מהסנכרון האחרון
                  </span>
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  checked={settings.autoSyncOnStartup}
                  onChange={(e) => updateSettings({ autoSyncOnStartup: e.target.checked })}
                  className="h-5 w-9 shrink-0 appearance-none rounded-full bg-slate-300 dark:bg-slate-600 checked:bg-teal-600 relative cursor-pointer transition-colors before:absolute before:top-0.5 before:start-0.5 before:h-4 before:w-4 before:rounded-full before:bg-white before:transition-transform checked:before:-translate-x-4"
                />
              </label>
            </div>
          )}

          {/* ══ Connect / one-off sync form ══════════════════════════ */}
          {currentView === "form" && (
            <>
              {/* ── Queued behind another sync (one bank login at a time) ─ */}
              {phase.name === "queued" && (
                <div className="flex flex-col items-center text-center py-6" role="status" aria-live="polite">
                  <div className="mb-4 h-10 w-10 rounded-full bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
                    <Clock className="h-5 w-5 text-slate-500" aria-hidden="true" />
                  </div>
                  <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">{QUEUED_LABEL}</p>
                  <p className="text-xs text-slate-400 mt-2 leading-relaxed">
                    {runningLabel ? `סנכרון ${runningLabel} פועל כעת.` : "סנכרון אחר פועל כעת."}
                    <br />
                    ההתחברות ל{institution.label} תתחיל אוטומטית מיד בסיומו.
                  </p>
                  <p className="text-xs text-slate-400 mt-3 tabular-nums" dir="ltr">{elapsed}s</p>
                  <button type="button" onClick={cancelQueued} className={`mt-5 w-full ${secondaryButton}`}>
                    ביטול
                  </button>
                </div>
              )}

              {/* ── Connecting: waiting for the bank to accept the login ─ */}
              {phase.name === "verifying" && (
                <div className="flex flex-col items-center text-center py-6" role="status" aria-live="polite">
                  <Loader2 className="h-10 w-10 animate-spin text-teal-600 mb-4" aria-hidden="true" />
                  <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">מאמת פרטי התחברות...</p>
                  <p className="text-xs text-slate-400 mt-2 leading-relaxed">
                    {institution.label} · בדרך כלל 10–40 שניות.
                    <br />
                    החשבון יתווסף רק לאחר שהבנק יאשר את ההתחברות.
                  </p>
                  <p className="text-xs text-slate-400 mt-3 tabular-nums" dir="ltr">{elapsed}s</p>
                </div>
              )}

              {/* ── Login accepted (2s, then the dialog closes) ─────── */}
              {phase.name === "verified" && (
                <div className="flex flex-col items-center text-center py-6" role="status" aria-live="polite">
                  <div className="mx-auto mb-4 h-12 w-12 rounded-full bg-emerald-100 dark:bg-emerald-900/40 flex items-center justify-center">
                    <Check className="h-6 w-6 text-emerald-600" />
                  </div>
                  <p className="text-base font-bold text-slate-800 dark:text-white">התחברות בוצעה בהצלחה!</p>
                  <p className="text-xs text-slate-400 mt-2">{institution.label} נוסף לחשבונות המחוברים · מושך נתונים ברקע...</p>
                </div>
              )}

              {/* ── Loading (one-off sync) ──────────────────────────── */}
              {phase.name === "loading" && (
                <div className="flex flex-col items-center text-center py-6" role="status" aria-live="polite">
                  <svg className="h-10 w-10 animate-spin text-teal-600 mb-4" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <circle className="opacity-20" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-90" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
                  </svg>
                  <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                    מתחברים ל{institution.label} ומושכים עסקאות…
                  </p>
                  <p className="text-xs text-slate-400 mt-2 leading-relaxed">
                    התהליך נמשך בדרך כלל 30–60 שניות.
                    <br />
                    אנא אל תסגרו את החלון.
                  </p>
                  <p className="text-xs text-slate-400 mt-3 tabular-nums" dir="ltr">{elapsed}s</p>
                </div>
              )}

              {/* ── Success ─────────────────────────────────────────── */}
              {phase.name === "success" && (
                <div className="text-center py-4" role="status">
                  <div className="mx-auto mb-4 h-12 w-12 rounded-full bg-emerald-100 dark:bg-emerald-900/40 flex items-center justify-center">
                    <Check className="h-6 w-6 text-emerald-600" />
                  </div>
                  <p className="text-base font-bold text-slate-800 dark:text-white">
                    {phase.result.savedCount > 0
                      ? `נוספו ${phase.result.savedCount.toLocaleString("he-IL")} עסקאות חדשות`
                      : "לא נמצאו עסקאות חדשות"}
                  </p>
                  <div className="text-xs text-slate-400 mt-2 space-y-0.5">
                    {phase.result.savedIncomeCount > 0 && (
                      <p>
                        {phase.result.savedExpenseCount} הוצאות ו-{phase.result.savedIncomeCount} הכנסות
                      </p>
                    )}
                    {phase.result.skippedCardPaymentCount > 0 && (
                      <p>{phase.result.skippedCardPaymentCount} חיובי כרטיסי אשראי דולגו — סנכרנו את הכרטיס עצמו לפירוט</p>
                    )}
                    {phase.result.duplicateCount > 0 && (
                      <p>{phase.result.duplicateCount} עסקאות כבר היו קיימות ולא שוכפלו</p>
                    )}
                    {phase.result.skippedPendingCount > 0 && (
                      <p>{phase.result.skippedPendingCount} עסקאות בהמתנה ייובאו לאחר שייקלטו סופית</p>
                    )}
                    {phase.result.savedCount > 0 && <p>העסקאות נשמרו כטיוטה — מומלץ לעבור על הסיווג.</p>}
                  </div>
                  <div className="flex gap-3 mt-6">
                    {connections.length > 0 && (
                      <button type="button" onClick={() => setView("list")} className={`flex-1 ${secondaryButton}`}>
                        לחשבונות המחוברים
                      </button>
                    )}
                    <button type="button" onClick={onClose} className={`flex-1 ${primaryButton}`}>
                      סגור
                    </button>
                  </div>
                </div>
              )}

              {/* ── Error ───────────────────────────────────────────── */}
              {phase.name === "error" && (
                <div className="py-2">
                  <div role="alert" className="rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-4 py-3 text-sm text-red-700 dark:text-red-300 leading-relaxed">
                    {phase.message}
                  </div>
                  <div className="flex gap-3 mt-6">
                    <button type="button" onClick={() => setPhase({ name: "form" })} className={`flex-1 ${primaryButton}`}>
                      נסה שוב
                    </button>
                    <button type="button" onClick={onClose} className={`flex-1 ${secondaryButton}`}>
                      סגור
                    </button>
                  </div>
                </div>
              )}

              {/* ── Form ────────────────────────────────────────────── */}
              {phase.name === "form" && (
                <form onSubmit={handleSubmit} autoComplete="off">
                  <label className="block mb-4">
                    <span className={labelClass}>בנק / חברת אשראי</span>
                    <select value={companyId} onChange={(e) => selectInstitution(e.target.value)} className={inputClass}>
                      <optgroup label="בנקים">
                        {INSTITUTIONS.filter((i) => i.kind === "bank").map((i) => (
                          <option key={i.id} value={i.id}>{i.label}</option>
                        ))}
                      </optgroup>
                      <optgroup label="כרטיסי אשראי">
                        {INSTITUTIONS.filter((i) => i.kind === "card").map((i) => (
                          <option key={i.id} value={i.id}>{i.label}</option>
                        ))}
                      </optgroup>
                    </select>
                  </label>

                  {institution.fields.map((field, idx) => {
                    const meta = FIELD_META[field];
                    return (
                      <label key={`${companyId}-${field}`} className="block mb-4">
                        <span className={labelClass}>{meta.label}</span>
                        <input
                          type={meta.type}
                          inputMode={meta.inputMode}
                          maxLength={meta.maxLength}
                          autoComplete={meta.autoComplete}
                          value={values[field] ?? ""}
                          onChange={(e) => setValues((v) => ({ ...v, [field]: e.target.value }))}
                          className={inputClass}
                          dir="ltr"
                          autoFocus={idx === 0}
                          spellCheck={false}
                        />
                      </label>
                    );
                  })}

                  <label className="block mb-4">
                    <span className={labelClass}>ייבוא עסקאות החל מתאריך</span>
                    <input
                      type="date"
                      value={startDate}
                      min={bounds.min}
                      max={bounds.max}
                      onChange={(e) => setStartDate(e.target.value)}
                      className={inputClass}
                    />
                  </label>

                  <label className="flex items-center gap-2 mb-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={remember}
                      onChange={(e) => setRemember(e.target.checked)}
                      className="h-4 w-4 rounded accent-teal-600"
                    />
                    <span className="text-sm text-slate-700 dark:text-slate-200">שמור את החיבור לסנכרון בלחיצה אחת</span>
                  </label>

                  <p className="flex items-start gap-2 text-[11px] text-slate-400 leading-relaxed mb-5">
                    <svg className="h-3.5 w-3.5 shrink-0 mt-0.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                      <path fillRule="evenodd" d="M5 9V7a5 5 0 0110 0v2a2 2 0 012 2v5a2 2 0 01-2 2H5a2 2 0 01-2-2v-5a2 2 0 012-2zm8-2v2H7V7a3 3 0 016 0z" clipRule="evenodd" />
                    </svg>
                    {remember
                      ? "פרטי ההתחברות נשמרים מוצפנים בשרת הסנכרון ולעולם אינם נשלחים חזרה לדפדפן. אם הבנק ידחה את ההתחברות, תוצג הודעה כאן והחיבור לא ינוסה שוב אוטומטית."
                      : "פרטי ההתחברות נשלחים בחיבור מוצפן, משמשים לסנכרון הזה בלבד ואינם נשמרים."}
                  </p>

                  <div className="flex gap-3">
                    <button type="submit" disabled={!canSubmit} className={`flex-1 ${primaryButton}`}>
                      {remember ? "התחבר וסנכרן" : "סנכרן"}
                    </button>
                    <button
                      type="button"
                      onClick={connections.length > 0 ? () => setView("list") : onClose}
                      className={`flex-1 ${secondaryButton}`}
                    >
                      {connections.length > 0 ? "חזרה" : "ביטול"}
                    </button>
                  </div>
                </form>
              )}
            </>
          )}
        </div>

        {/* Footer — list-view actions, always visible however long the list gets */}
        {currentView === "list" && (
          <div className="shrink-0 border-t border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900 px-6 py-4 space-y-3">
            {connections.length > 1 && <StartDateForAll />}
            <div className="flex gap-3">
              <button type="button" onClick={() => openForm()} className={`flex-1 inline-flex items-center justify-center gap-1.5 ${secondaryButton}`}>
                <Plus className="h-4 w-4" />
                חיבור חשבון נוסף
              </button>
              <button type="button" onClick={onClose} className={`flex-1 ${primaryButton}`}>
                סגור
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Connected account card ─────────────────────────────────────────────────

function ConnectionCard({
  connection,
  syncing,
  queued,
  anotherSyncing,
  onSync,
  onUpdateCredentials,
  onDisconnect,
  onSaveStartDate,
}: {
  connection: BankConnection;
  syncing: boolean;
  /** Waiting for the sync that's running now (one bank login at a time). */
  queued: boolean;
  anotherSyncing: boolean;
  onSync: () => void;
  onUpdateCredentials: () => void;
  onDisconnect: () => void;
  onSaveStartDate: (startDate: string) => Promise<void>;
}) {
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [editingDate, setEditingDate] = useState(false);
  const [draftDate, setDraftDate] = useState("");
  const [savingDate, setSavingDate] = useState(false);
  const [dateError, setDateError] = useState<string | null>(null);
  const bounds = startDateBounds();

  function startEditing() {
    setDraftDate(connection.startDate ?? connection.syncedFrom ?? bounds.max);
    setDateError(null);
    setEditingDate(true);
  }

  async function handleSaveDate() {
    if (!draftDate) return;
    setSavingDate(true);
    setDateError(null);
    try {
      await onSaveStartDate(draftDate);
      setEditingDate(false);
    } catch (err) {
      setDateError(startDateError(err));
    } finally {
      setSavingDate(false);
    }
  }
  const institution = findInstitution(connection.companyId);
  const needsAttention = connection.status === "needs_attention";
  const state = connectionState(connection, syncing);
  const inProgress = state === "syncing";
  const stateMeta = CONNECTION_STATE_LABELS[state];
  // session_expired keeps the stored login: the user can retry without typing it again.
  const canRetry = state === "session_expired";
  const lastFailed = state === "unstable" || (state === "sync_incomplete" && !!connection.lastErrorCode);
  const dotClass =
    state === "active"
      ? "bg-emerald-500"
      : inProgress
        ? "bg-teal-500 animate-pulse"
        : state === "unstable"
          ? "bg-rose-500"
          : "bg-amber-500";
  const stateClass =
    state === "active"
      ? "text-emerald-700 dark:text-emerald-400"
      : inProgress
        ? "text-teal-700 dark:text-teal-400 font-semibold"
        : state === "unstable"
          ? "text-rose-600 dark:text-rose-400"
          : "text-amber-700 dark:text-amber-400 font-semibold";

  return (
    <div
      className={`rounded-2xl border p-4 ${
        needsAttention
          ? "border-amber-300/80 dark:border-amber-700/60 bg-amber-50/50 dark:bg-amber-950/20"
          : "border-slate-200/60 dark:border-slate-700/60"
      }`}
    >
      <div className="flex items-center gap-3">
        <span
          className={`h-10 w-10 shrink-0 rounded-xl flex items-center justify-center text-sm font-bold ${
            MARK_STYLES[institution?.source ?? "bank"]
          }`}
          aria-hidden="true"
        >
          {institution?.mark ?? "?"}
        </span>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold text-slate-800 dark:text-slate-100">
            {institution?.label ?? connection.companyId}{" "}
            <span className="text-xs font-normal text-slate-400 tabular-nums" dir="ltr">{connection.maskedLogin}</span>
          </p>
          <p className="flex items-center gap-1.5 text-xs mt-0.5" role={inProgress || queued ? "status" : undefined} aria-live="polite">
            {queued && !syncing ? (
              <>
                <Clock className="h-3 w-3 shrink-0 text-slate-500" aria-hidden="true" />
                <span className="text-slate-600 dark:text-slate-300 font-semibold">{QUEUED_LABEL}</span>
              </>
            ) : (
              <>
                {inProgress ? (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-teal-600" aria-hidden="true" />
                ) : (
                  <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
                )}
                <span className={stateClass}>{inProgress ? stateMeta.label : <>סטטוס: {stateMeta.label}</>}</span>
              </>
            )}
          </p>
          <p className="text-[11px] text-slate-400 mt-0.5">
            {connection.lastSyncAt ? (
              <>סונכרן לאחרונה: <span dir="ltr" className="tabular-nums">{formatSyncTime(connection.lastSyncAt)}</span></>
            ) : (
              "טרם סונכרן"
            )}
          </p>
          <p className="text-[11px] text-slate-400 mt-0.5">
            {connection.sessionSavedAt ? (
              <>
                מכשיר מהימן נשמר:{" "}
                <span dir="ltr" className="tabular-nums">{formatSyncTime(connection.sessionSavedAt)}</span>
              </>
            ) : (
              "מכשיר מהימן: יישמר בהתחברות המוצלחת הבאה"
            )}
          </p>
          {!editingDate && (
            <p className="text-[11px] text-slate-400 mt-0.5">
              מושך החל מ:{" "}
              {connection.startDate ? (
                <span dir="ltr" className="tabular-nums">{formatDate(connection.startDate)}</span>
              ) : (
                "לא הוגדר"
              )}
              {needsBackfill(connection) && <span className="text-teal-600 dark:text-teal-400"> · יושלם בסנכרון הבא</span>}{" "}
              <button
                type="button"
                onClick={startEditing}
                className="text-teal-600 dark:text-teal-400 font-semibold hover:underline px-1"
              >
                ערוך
              </button>
            </p>
          )}
        </div>
      </div>

      {editingDate && (
        <div className="mt-3">
          <label className="block">
            <span className={labelClass}>משיכת עסקאות החל מתאריך</span>
            <input
              type="date"
              value={draftDate}
              min={bounds.min}
              max={bounds.max}
              onChange={(e) => setDraftDate(e.target.value)}
              className={inputClass}
            />
          </label>
          <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
            עד שנה אחורה. תאריך מוקדם יותר יושלם בסנכרון הבא; עסקאות שכבר יובאו לא יימחקו.
          </p>
          {dateError && (
            <p role="alert" className="text-xs text-red-700 dark:text-red-300 mt-2">
              {dateError}
            </p>
          )}
          <div className="flex gap-2 mt-2">
            <button
              type="button"
              onClick={handleSaveDate}
              disabled={!draftDate || savingDate}
              className={`flex-1 inline-flex items-center justify-center gap-2 ${primaryButton}`}
            >
              {savingDate && <Loader2 className="h-4 w-4 animate-spin" />}
              שמור
            </button>
            <button
              type="button"
              onClick={() => setEditingDate(false)}
              disabled={savingDate}
              className={`flex-1 ${secondaryButton}`}
            >
              ביטול
            </button>
          </div>
        </div>
      )}

      {needsAttention && (
        <p className="flex items-start gap-1.5 text-xs text-amber-800 dark:text-amber-300 mt-3 leading-relaxed">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          {attentionReason(connection.lastErrorCode)}
        </p>
      )}
      {(state === "syncing" || (state === "sync_incomplete" && !connection.lastErrorCode)) && (
        <p className="text-[11px] text-slate-400 mt-2 leading-relaxed">{stateMeta.hint}</p>
      )}
      {lastFailed && (
        <p className="text-[11px] text-rose-600 dark:text-rose-400 mt-2 leading-relaxed">
          {ERROR_MESSAGES[connection.lastErrorCode as BankSyncErrorCode] ?? connection.lastErrorCode}
          {stateMeta.hint && <span className="block text-slate-400 mt-0.5">{stateMeta.hint}</span>}
        </p>
      )}

      <div className="flex items-center gap-2 mt-3">
        {needsAttention && !canRetry ? (
          <button
            type="button"
            onClick={onUpdateCredentials}
            className="flex-1 rounded-xl bg-amber-500 text-white px-4 py-2.5 text-sm font-semibold shadow-sm hover:bg-amber-600 transition-colors min-h-[44px]"
          >
            עדכון פרטי התחברות
          </button>
        ) : canRetry ? (
          <>
            <button
              type="button"
              onClick={onSync}
              disabled={syncing || queued}
              className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-amber-500 text-white px-4 py-2.5 text-sm font-semibold shadow-sm hover:bg-amber-600 transition-colors disabled:opacity-40 disabled:cursor-not-allowed min-h-[44px]"
            >
              {syncing ? <Loader2 className="h-4 w-4 animate-spin" /> : queued ? <Clock className="h-4 w-4" /> : <RefreshCw className="h-4 w-4" />}
              {syncing ? "מסנכרן…" : queued ? "בתור…" : "נסה שוב"}
            </button>
            <button
              type="button"
              onClick={onUpdateCredentials}
              disabled={syncing}
              className="rounded-xl px-3 py-2.5 text-xs font-semibold text-amber-700 dark:text-amber-300 hover:bg-amber-100/60 dark:hover:bg-amber-900/30 transition-colors disabled:opacity-40 min-h-[44px]"
            >
              עדכון פרטים
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={onSync}
            disabled={syncing || queued}
            className={`flex-1 inline-flex items-center justify-center gap-2 ${primaryButton}`}
            title={anotherSyncing && !queued ? "סנכרון אחר פועל — הסנכרון יתווסף לתור" : undefined}
          >
            {syncing ? <Loader2 className="h-4 w-4 animate-spin" /> : queued ? <Clock className="h-4 w-4" /> : <RefreshCw className="h-4 w-4" />}
            {syncing ? "מסנכרן…" : queued ? "בתור…" : anotherSyncing ? "הוסף לתור" : "סנכרן עכשיו"}
          </button>
        )}
        {confirmDisconnect ? (
          <>
            <button
              type="button"
              onClick={onDisconnect}
              className="rounded-xl bg-rose-500 text-white px-3 py-2.5 text-xs font-semibold hover:bg-rose-600 transition-colors min-h-[44px]"
            >
              נתק
            </button>
            <button
              type="button"
              onClick={() => setConfirmDisconnect(false)}
              className="rounded-xl px-3 py-2.5 text-xs text-slate-500 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors min-h-[44px]"
            >
              ביטול
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmDisconnect(true)}
            disabled={syncing}
            className="rounded-xl px-3 py-2.5 text-xs text-slate-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition-colors disabled:opacity-40 min-h-[44px]"
            title="מחיקת פרטי ההתחברות השמורים"
          >
            ניתוק
          </button>
        )}
      </div>
    </div>
  );
}

/** One date for every connected account, so banks and cards line up. */
function StartDateForAll() {
  const { setStartDateForAll } = useBankSync();
  const bounds = startDateBounds();
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState(defaultStartDate);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  async function handleApply() {
    if (!date) return;
    setSaving(true);
    setMessage(null);
    try {
      const failed = await setStartDateForAll(date);
      setMessage(
        failed === 0
          ? { kind: "success", text: `כל החשבונות יימשכו החל מ-${formatDate(date)}.` }
          : { kind: "error", text: `העדכון נכשל ב-${failed} חשבונות. נסו שוב.` },
      );
      if (failed === 0) setOpen(false);
    } catch (err) {
      setMessage({ kind: "error", text: startDateError(err) });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      {open ? (
        <div className="rounded-2xl border border-slate-200/60 dark:border-slate-700/60 p-4">
          <label className="block">
            <span className={labelClass}>קבע תאריך משיכה לכל החשבונות</span>
            <input
              type="date"
              value={date}
              min={bounds.min}
              max={bounds.max}
              onChange={(e) => setDate(e.target.value)}
              className={inputClass}
            />
          </label>
          <div className="flex gap-2 mt-3">
            <button
              type="button"
              onClick={handleApply}
              disabled={!date || saving}
              className={`flex-1 inline-flex items-center justify-center gap-2 ${primaryButton}`}
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              החל על כל החשבונות
            </button>
            <button type="button" onClick={() => setOpen(false)} disabled={saving} className={`flex-1 ${secondaryButton}`}>
              ביטול
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => {
            setMessage(null);
            setOpen(true);
          }}
          className={`w-full ${secondaryButton}`}
        >
          קבע תאריך משיכה לכל החשבונות
        </button>
      )}
      {message && (
        <p
          role={message.kind === "error" ? "alert" : "status"}
          className={`text-xs mt-2 ${
            message.kind === "error" ? "text-red-700 dark:text-red-300" : "text-emerald-700 dark:text-emerald-400"
          }`}
        >
          {message.text}
        </p>
      )}
    </div>
  );
}
