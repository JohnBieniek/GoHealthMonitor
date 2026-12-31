import targets from "../../config/targets.json" with { type: "json" };

type Target = (typeof targets)[number];
type CheckResult = Target & {
  statusCode: number;
  latencyMs: number;
  checkedAt: string;
  healthy: boolean;
  error?: string;
};

const snapshotKey = "status:latest";
const alertKeyPrefix = "alert:";
const retryKey = "alert-delivery:retry";
const receiptKey = "alert-delivery:accepted";
const retryDelaysMs = [15, 30, 60, 120, 240, 360].map((minutes) => minutes * 60_000);
const mountPath = "/warden";
const dashboardURL = "https://experiencewhimsy.com/warden/";

type Issue = {
  kind: "down" | "latency";
  result: CheckResult;
};

type AlertState = {
  kind: Issue["kind"];
  alertedAt: string;
};

type IssueReference = { id: string; kind: Issue["kind"] };
type PendingDelivery = {
  attemptId: string;
  issues: IssueReference[];
  attempts: number;
  nextAttemptAt: number;
};
type AcceptedDelivery = {
  attemptId: string;
  issues: IssueReference[];
  alertedAt: string;
};

function logAlertError(code: string, error: unknown, details: Record<string, unknown> = {}): void {
  const errorCode = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  console.error(JSON.stringify({
    message: "monitor alert processing failed",
    code,
    error: error instanceof Error ? error.message : String(error),
    errorCode,
    ...details,
  }));
}

async function saveAcceptedAlerts(env: Env, delivery: AcceptedDelivery): Promise<void> {
  await Promise.all(delivery.issues.map((issue) => env.STATUS.put(`${alertKeyPrefix}${issue.id}`,
    JSON.stringify({ kind: issue.kind, alertedAt: delivery.alertedAt } satisfies AlertState))));
}

async function checkTarget(target: Target): Promise<CheckResult> {
  const started = performance.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("timeout"), 8_000);
  try {
    const response = await fetch(target.url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "GoHealthMonitor-Edge/1.0" },
    });
    return {
      ...target,
      statusCode: response.status,
      latencyMs: Math.round(performance.now() - started),
      checkedAt: new Date().toISOString(),
      healthy: response.status >= 200 && response.status < 400,
    };
  } catch (error) {
    return {
      ...target,
      statusCode: 0,
      latencyMs: Math.round(performance.now() - started),
      checkedAt: new Date().toISOString(),
      healthy: false,
      error: error instanceof Error ? error.message : "Request failed",
    };
  } finally {
    clearTimeout(timeout);
  }
}

function issueFor(result: CheckResult, threshold: number): Issue | null {
  if (!result.healthy) return { kind: "down", result };
  if (result.latencyMs > threshold) return { kind: "latency", result };
  return null;
}

function escapeHTML(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

async function sendAlerts(env: Env, results: CheckResult[]): Promise<void> {
  if (!env.ALERT_EMAIL || !env.ALERT_FROM || !env.ALERT_TO || !env.LATENCY_THRESHOLD_MS) {
    console.log(JSON.stringify({ message: "monitor alerts disabled for this environment" }));
    return;
  }
  const threshold = Number(env.LATENCY_THRESHOLD_MS);
  const issues = results.map((result) => issueFor(result, threshold)).filter((issue): issue is Issue => issue !== null);
  const [pending, receipt] = await Promise.all([
    env.STATUS.get<PendingDelivery>(retryKey, "json"),
    env.STATUS.get<AcceptedDelivery>(receiptKey, "json"),
  ]);
  const delivery = receipt?.attemptId === pending?.attemptId ? null : pending;
  const states = await Promise.all(results.map((result) => env.STATUS.get<AlertState>(`${alertKeyPrefix}${result.id}`, "json")));
  const activeReceiptIssues = receipt?.issues.filter((entry) => issues.some((issue) => issue.result.id === entry.id && issue.kind === entry.kind)) ?? [];
  if (receipt) {
    // Repair only still-active incidents, never restoring an alert that has recovered.
    const missing = activeReceiptIssues.filter((entry) => states[results.findIndex((result) => result.id === entry.id)]?.kind !== entry.kind);
    await saveAcceptedAlerts(env, { ...receipt, issues: missing });
    for (const entry of missing) {
      states[results.findIndex((result) => result.id === entry.id)] = { kind: entry.kind, alertedAt: receipt.alertedAt };
    }
  }
  const pruneReceipt = async (): Promise<void> => {
    if (!receipt || activeReceiptIssues.length === receipt.issues.length) return;
    if (activeReceiptIssues.length === 0) await env.STATUS.delete(receiptKey);
    else await env.STATUS.put(receiptKey, JSON.stringify({ ...receipt, issues: activeReceiptIssues }));
  };
  const newIssues = issues.filter((issue) => {
    const index = results.findIndex((result) => result.id === issue.result.id);
    return states[index]?.kind !== issue.kind;
  });

  const activeIDs = new Set(issues.map((issue) => issue.result.id));
  await Promise.all(results.filter((result) => !activeIDs.has(result.id) && states[results.indexOf(result)] !== null)
    .map((result) => env.STATUS.delete(`${alertKeyPrefix}${result.id}`)));
  if (newIssues.length === 0) {
    if (pending) await env.STATUS.delete(retryKey);
    await pruneReceipt();
    return;
  }
  if (delivery && Date.now() < delivery.nextAttemptAt) {
    await pruneReceipt();
    return;
  }

  const lines = newIssues.map(({ kind, result }) => [
    `${result.name}: ${kind === "down" ? "DOWN" : "LATENCY SPIKE"}`,
    `URL: ${result.url}`,
    `HTTP: ${result.statusCode || "ERR"}`,
    `Latency: ${result.latencyMs} ms`,
    `Checked: ${result.checkedAt}`,
  ].join("\n"));
  const rows = newIssues.map(({ kind, result }) => `<tr>
    <td style="padding:8px;border-bottom:1px solid #d7ddd9"><strong>${escapeHTML(result.name)}</strong></td>
    <td style="padding:8px;border-bottom:1px solid #d7ddd9">${kind === "down" ? "Down" : "Latency spike"}</td>
    <td style="padding:8px;border-bottom:1px solid #d7ddd9">${result.statusCode || "ERR"}</td>
    <td style="padding:8px;border-bottom:1px solid #d7ddd9">${result.latencyMs} ms</td>
  </tr>`).join("");
  const count = newIssues.length;
  const attempts = (delivery?.attempts ?? 0) + 1;
  const attemptId = crypto.randomUUID();
  const nextAttemptAt = Date.now() + retryDelaysMs[Math.min(attempts - 1, retryDelaysMs.length - 1)];
  const issueReferences = newIssues.map(({ kind, result }) => ({ id: result.id, kind }));
  // Save the pending attempt first: a rejected send must not be retried every cron tick.
  await env.STATUS.put(retryKey, JSON.stringify({
    attemptId, issues: issueReferences, attempts, nextAttemptAt,
  } satisfies PendingDelivery));
  let response;
  try {
    response = await env.ALERT_EMAIL.send({
      to: env.ALERT_TO,
      from: { email: env.ALERT_FROM, name: "Whimsy's Warden" },
      subject: `[Whimsy's Warden] ${count} new service alert${count === 1 ? "" : "s"}`,
      text: `Whimsy's Warden detected ${count} new incident${count === 1 ? "" : "s"}.\n\n${lines.join("\n\n")}\n\nDashboard: ${dashboardURL}`,
      html: `<div style="font-family:Arial,sans-serif;color:#111014"><h1 style="color:#4b0c83">Whimsy's Warden</h1>
        <p>Detected ${count} new incident${count === 1 ? "" : "s"}.</p>
        <table style="border-collapse:collapse;width:100%"><thead><tr><th align="left">Service</th><th align="left">Alert</th><th align="left">HTTP</th><th align="left">Latency</th></tr></thead><tbody>${rows}</tbody></table>
        <p><a href="${dashboardURL}" style="color:#4b0c83">Open Whimsy's Warden</a></p></div>`,
    });
  } catch (error) {
    logAlertError("ALERT_EMAIL_SEND_FAILED", error, { attempts, nextAttemptAt: new Date(nextAttemptAt).toISOString(), alerts: count });
    await pruneReceipt();
    return;
  }
  console.log(JSON.stringify({ message: "monitor alerts accepted", messageId: response.messageId, alerts: count }));
  const accepted: AcceptedDelivery = { attemptId, issues: issueReferences, alertedAt: new Date().toISOString() };
  try {
    // A receipt protects against duplicate mail if a later per-target state write fails.
    await env.STATUS.put(receiptKey, JSON.stringify(accepted));
  } catch (error) {
    logAlertError("ALERT_RECEIPT_WRITE_FAILED", error, { accepted: true, messageId: response.messageId });
  }
  try {
    await saveAcceptedAlerts(env, accepted);
  } catch (error) {
    logAlertError("ALERT_STATE_WRITE_FAILED", error, { accepted: true, messageId: response.messageId });
  }
}

async function collect(env: Env, alert = false): Promise<{ checkedAt: string; results: CheckResult[] }> {
  const results = await Promise.all(targets.map((target) => checkTarget(target)));
  const snapshot = { checkedAt: new Date().toISOString(), results };
  await env.STATUS.put(snapshotKey, JSON.stringify(snapshot));
  if (alert) {
    try {
      await sendAlerts(env, results);
    } catch (error) {
      logAlertError("ALERT_PROCESSING_FAILED", error);
    }
  }
  console.log(JSON.stringify({ message: "health checks complete", healthy: results.filter((item) => item.healthy).length, total: results.length }));
  return snapshot;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" },
  });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === mountPath) return Response.redirect(`${url.origin}${mountPath}/`, 308);
    const mounted = url.pathname.startsWith(`${mountPath}/`);
    const pathname = mounted ? url.pathname.slice(mountPath.length) : url.pathname;
    try {
      if (pathname === "/api/status") {
        const stored = await env.STATUS.get(snapshotKey, "json");
        return stored ? json(stored) : json(await collect(env));
      }
      if (pathname === "/api/refresh" && request.method === "POST") {
        return json(await collect(env));
      }
      if (pathname === "/api/health") {
        return json({ status: "ok", targetCount: targets.length });
      }
      if (!mounted) return env.ASSETS.fetch(request);
      const assetURL = new URL(request.url);
      assetURL.pathname = pathname;
      return env.ASSETS.fetch(new Request(assetURL, request));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      console.error(JSON.stringify({ message: "request failed", error: message, path: url.pathname }));
      return json({ error: "Health data is temporarily unavailable" }, 503);
    }
  },
  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(collect(env, true));
  },
} satisfies ExportedHandler<Env>;
