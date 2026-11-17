/**
 * Local home sync: runs the bank sync on this PC instead of Cloud Run.
 *
 * The card companies (Isracard, Cal, Max) answer Google Cloud's IP addresses
 * with 403 at their login page. From a home connection in Israel they don't,
 * so this script scrapes from here and writes straight into the live
 * Firestore (takziv-25fd8) through the very same code the API uses: the same
 * leases, the same deduplication, the same KMS-encrypted credentials. A
 * connection added here shows up in the app like any other.
 *
 *   npm run sync:local                          sync every saved connection
 *   npm run sync:local -- --only isracard,max   only these companies
 *   npm run sync:local -- --connect isracard    add (or re-enter) a login, then sync it
 *
 * Authentication is YOUR Google account, not a key file:
 *   gcloud auth application-default login       (once; sync-now.bat offers it)
 * The project owner can use the KMS key the credentials are encrypted with,
 * so nothing in the cloud needs extra permissions. Credentials typed into
 * --connect go to the bank and to KMS-encrypted storage only; they are never
 * accepted as flags (shell history) and never printed.
 *
 * Console output is English on purpose: the Windows console has no
 * right-to-left support, so Hebrew would print with its letters reversed.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { CompanyTypes } from "israeli-bank-scrapers";
import { NoTerminalError, prompt } from "./terminal.js";

const PROJECT_ID = "takziv-25fd8";
const KMS_KEY = `projects/${PROJECT_ID}/locations/me-west1/keyRings/takziv/cryptoKeys/bank-credentials`;
// build/server/scripts/local-sync.js → server/.secrets/local-sync.json (git-ignored)
const CONFIG_FILE = fileURLToPath(new URL("../../../.secrets/local-sync.json", import.meta.url));

const USAGE = `Usage: sync-now.bat [options]      (or: npm run sync:local -- [options])

  (no options)          sync every saved connection
  --only <companies>    only these, e.g. --only isracard,max
  --connect <company>   add a connection (or re-enter its password), then sync it
  --since <YYYY-MM-DD>  with --connect: fetch from this date (default: 1st of last month)
  --show-browser        open a visible browser window (e.g. to type an SMS code)
  --user <uid|email>    the Firebase user, if the project has more than one

Companies: isracard, max, cal, amex, hapoalim, leumi, discount, mizrahi`;

const { values: args } = parseArgs({
  options: {
    only: { type: "string" },
    connect: { type: "string" },
    since: { type: "string" },
    "show-browser": { type: "boolean", default: false },
    user: { type: "string" },
    // Set by sync-now.bat when Task Scheduler runs it; nothing to do here.
    scheduled: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const COMPANY_ALIASES: Record<string, string> = { cal: "visaCal", visacal: "visaCal" };
const COMPANY_LABELS: Record<string, string> = {
  isracard: "Isracard",
  max: "Max",
  visaCal: "Cal",
  amex: "Amex",
  hapoalim: "Bank Hapoalim",
  leumi: "Bank Leumi",
  discount: "Discount Bank",
  mizrahi: "Mizrahi Tefahot",
};
const FIELD_LABELS: Record<string, string> = {
  userCode: "User code",
  username: "Username",
  id: "ID number (teudat zehut)",
  password: "Password",
  num: "Identification code",
  card6Digits: "Last 6 digits of the card",
};
const SECRET_FIELDS = new Set(["password", "card6Digits", "otpLongTermToken"]);

const ERROR_TEXT: Record<string, string> = {
  BANK_INVALID_CREDENTIALS: "Wrong username or password.",
  BANK_OTP_REQUIRED: "The site asked for an SMS code. Run again with --show-browser and type the code in the window that opens.",
  BANK_CHANGE_PASSWORD: "The site wants a new password. Change it on the website, then run --connect again.",
  BANK_ACCOUNT_BLOCKED: "The account is blocked. Contact the company.",
  BANK_TIMEOUT: "The site did not respond in time. Try again later.",
  BANK_ERROR: "The site returned an error or blocked the request.",
  SAVE_FAILED: "Transactions were fetched but saving failed. Run again - nothing will be duplicated.",
  SCRAPE_IN_PROGRESS: "Another sync of this account is running (in the app or the cloud). Try again in a few minutes.",
  CONNECTION_NEEDS_ATTENTION: "This connection needs its login re-entered: run with --connect.",
  CREDENTIAL_STORE_UNAVAILABLE:
    "No access to the encryption key (KMS). Make sure you signed in with the project owner's Google account.",
  INTERNAL_ERROR: "Unexpected error.",
};

function fail(message: string): never {
  console.error(`\nERROR: ${message}\n`);
  process.exit(1);
}

function readConfig(): { uid?: string } {
  try {
    return JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
  } catch {
    return {};
  }
}

function writeConfig(config: { uid: string }) {
  mkdirSync(dirname(CONFIG_FILE), { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + "\n");
}

/** An explanation for a Google auth / permission failure, or null if it's something else. */
function authProblem(err: unknown): string | null {
  const text = String((err as Error)?.message ?? err);
  if (/default credentials|invalid_grant|reauth|Could not refresh|invalid_rapt/i.test(text)) {
    return (
      "This PC has no active Google sign-in.\n" +
      "  Run once:  gcloud auth application-default login\n" +
      "  and sign in with the Google account that owns the project (sync-now.bat offers to do this)."
    );
  }
  if (/PERMISSION_DENIED|7 PERMISSION|403/i.test(text) && /kms|cryptoKey|firestore|datastore/i.test(text)) {
    return (
      "The signed-in Google account has no access to project takziv-25fd8.\n" +
      "  Sign in again with the owner's account:  gcloud auth application-default login"
    );
  }
  return null;
}

/** Where `gcloud auth application-default login` stores the sign-in. */
function adcFile() {
  if (process.env.CLOUDSDK_CONFIG) return join(process.env.CLOUDSDK_CONFIG, "application_default_credentials.json");
  return process.platform === "win32"
    ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "gcloud", "application_default_credentials.json")
    : join(homedir(), ".config", "gcloud", "application_default_credentials.json");
}

function normalizeCompany(raw: string) {
  const key = raw.trim();
  return COMPANY_ALIASES[key.toLowerCase()] ?? key;
}

const label = (companyId: string) => COMPANY_LABELS[companyId] ?? companyId;

async function main(): Promise<number> {
  if (args.help) {
    console.log(USAGE);
    return 0;
  }

  // ── Environment, before anything Google is loaded ────────────────
  // Credentials must be sealed with the production KMS key, or the app and the
  // cloud job couldn't read them (and vice versa).
  process.env.KMS_CREDENTIALS_KEY ||= KMS_KEY;
  process.env.FIREBASE_PROJECT_ID ||= PROJECT_ID;
  // Your own Google login (ADC), not the dev service-account key from .env:
  // that key has no access to KMS, and doesn't need any.
  if (process.env.LOCAL_SYNC_USE_KEY_FILE !== "true") delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  // Checked up front: without it the Google libraries hunt for a cloud
  // metadata server for a while, then fail from a background promise.
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS && !existsSync(adcFile())) {
    fail(authProblem(new Error("default credentials"))!);
  }
  if (args["show-browser"]) {
    process.env.SCRAPER_SHOW_BROWSER = "true";
    // Time to read and type a one-time code.
    process.env.SCRAPE_TIMEOUT_MS ||= String(6 * 60 * 1000);
  }

  const [{ adminAuth, adminDb }, { ApiError }, repo, sync, support, { SCRAPERS }] = await Promise.all([
    import("../src/firebaseAdmin.js"),
    import("../src/errors.js"),
    import("../src/connectionRepository.js"),
    import("../src/connectionSync.js"),
    import("../src/syncSupport.js"),
    import("israeli-bank-scrapers"),
  ]);

  const describe = (err: unknown) => {
    const auth = authProblem(err);
    if (auth) return auth;
    if (err instanceof ApiError) {
      const why = ERROR_TEXT[err.code] ?? err.code;
      const detail = err.details?.internalMessage ? `\n      (${String(err.details.internalMessage).slice(0, 200)})` : "";
      return `${why}${detail}`;
    }
    return String((err as Error)?.message ?? err);
  };

  // ── Who ───────────────────────────────────────────────────────────
  let uid: string;
  try {
    let found = args.user
      ? args.user.includes("@")
        ? (await adminAuth.getUserByEmail(args.user)).uid
        : args.user
      : readConfig().uid;
    if (!found) {
      const users = await adminDb.collection("users").listDocuments();
      if (users.length !== 1) fail(`Found ${users.length} users in the project. Run once with --user <your e-mail>.`);
      found = users[0].id;
    }
    uid = found;
    writeConfig({ uid });
  } catch (err) {
    fail(authProblem(err) ?? `Could not identify the user: ${describe(err)}`);
  }

  const summary = (outcome: Parameters<typeof support.syncResponseBody>[0]) => {
    const body = support.syncResponseBody(outcome);
    return (
      `${body.savedCount} new transactions` +
      (body.alreadySavedCount ? `, ${body.alreadySavedCount} already in the app` : "") +
      (body.skippedPendingCount ? `, ${body.skippedPendingCount} pending (imported once they settle)` : "")
    );
  };

  // ── --connect: a new login (or a new password for an existing one) ──
  if (args.connect) {
    const companyId = normalizeCompany(args.connect) as CompanyTypes;
    if (!SCRAPERS[companyId]) fail(`Unknown company: ${args.connect}\n\n${USAGE}`);
    const startDate = args.since ?? sync.defaultStartYmd();
    if (!sync.isValidStartDate(startDate)) {
      fail("Invalid --since date (YYYY-MM-DD, at most a year back, not in the future).");
    }

    console.log(
      `\nConnecting ${label(companyId)}. Your login goes only to the company's website,` +
        ` and is stored encrypted (Cloud KMS) in your account.\n`,
    );
    const credentials: Record<string, string> = {};
    try {
      for (const field of SCRAPERS[companyId].loginFields) {
        credentials[field] = (await prompt(`  ${FIELD_LABELS[field] ?? field}`, SECRET_FIELDS.has(field))).trim();
      }
    } catch (err) {
      if (err instanceof NoTerminalError) {
        fail("No console window to type the password in. Double-click sync-now.bat, or run it from PowerShell.");
      }
      throw err;
    }

    console.log(`\nSigning in to ${label(companyId)} and fetching transactions since ${startDate}... (can take a few minutes)`);
    try {
      const { outcome } = await sync.connectAndSync(uid, companyId, credentials, { startDate, attemptId: randomUUID() });
      console.log(`OK  ${label(companyId)}: connection saved. ${summary(outcome)}`);
      return 0;
    } catch (err) {
      console.error(`ERR ${label(companyId)}: ${describe(err)}`);
      return 1;
    }
  }

  // ── Sync every saved connection ──────────────────────────────────
  let connections: Awaited<ReturnType<typeof repo.listConnections>>;
  try {
    connections = await repo.listConnections(uid);
  } catch (err) {
    fail(authProblem(err) ?? describe(err));
  }
  const only = args.only ? new Set(args.only.split(",").map(normalizeCompany)) : null;
  const selected = connections.filter((c) => !only || only.has(c.companyId));
  if (selected.length === 0) {
    console.log(
      `\nNo saved connections${only ? " for those companies" : " yet"}. Add one:  sync-now.bat --connect isracard`,
    );
    return 0;
  }

  console.log(`\nSyncing ${selected.length} ${selected.length === 1 ? "account" : "accounts"} from this PC...\n`);
  let failed = 0;
  for (const c of selected) {
    const name = `${label(c.companyId)} (${c.maskedLogin})`;
    if (c.status === "needs_attention" && !sync.canRetryWithoutNewCredentials(c)) {
      console.log(`!!  ${name}: needs its login re-entered - sync-now.bat --connect ${c.companyId}`);
      failed++;
      continue;
    }
    const startedAt = Date.now();
    process.stdout.write(`... ${name}: `);
    try {
      const { outcome } = await sync.syncSavedConnection(uid, c.id);
      console.log(`OK, ${summary(outcome)} (${Math.round((Date.now() - startedAt) / 1000)}s)`);
    } catch (err) {
      failed++;
      console.log(`FAILED. ${describe(err)}`);
      // No point trying the rest without Google access.
      if (authProblem(err)) break;
    }
  }
  console.log(
    failed
      ? `\nDone: ${selected.length - failed} succeeded, ${failed} failed.`
      : "\nAll synced. Open the app to review the new transactions.",
  );
  return failed ? 1 : 0;
}

// The Google clients can reject from promises nobody awaits (connection setup).
process.on("unhandledRejection", (err) => {
  console.error(`
ERROR: ${authProblem(err) ?? String((err as Error)?.stack ?? err)}
`);
  process.exit(1);
});

main().then(
  // firebase-admin keeps gRPC channels open, so exit explicitly.
  (code) => process.exit(code),
  (err) => {
    console.error(`\nERROR: ${authProblem(err) ?? String((err as Error)?.stack ?? err)}\n`);
    process.exit(1);
  },
);
