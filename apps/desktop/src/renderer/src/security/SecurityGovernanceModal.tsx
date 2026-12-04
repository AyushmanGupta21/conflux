import React, { useEffect, useMemo, useState } from "react";
import {
  ShieldCheck,
  ShieldAlert,
  KeyRound,
  ScanSearch,
  SlidersHorizontal,
  LockKeyhole,
  X,
  Trash2,
  CircleAlert,
  CircleCheck,
  CircleX,
  TriangleAlert,
  Play,
  FileKey2,
  Inbox,
} from "lucide-react";
import type { SecurityAuditVectorResult } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { sentenceCase } from "../lib/format";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Tooltip } from "../components/ui/tooltip";
import { Input, Textarea, Label, FieldError, FieldHint } from "../components/ui/input";
import { Checkbox } from "../components/ui/checkbox";
import { Switch } from "../components/ui/switch";
import { EmptyState } from "../components/ui/empty-state";
import { SkeletonRows } from "../components/ui/skeleton";
import { Separator } from "../components/ui/separator";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../components/ui/tabs";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { useSecurityStore } from "./securityStore";

interface SecurityGovernanceModalProps {
  onClose?: (() => void) | undefined;
}

type SecurityTab = "credentials" | "scanner" | "env-filter" | "privacy" | "audit";

const AUDIT_STATUS_SPEC: Record<
  SecurityAuditVectorResult["status"],
  { tone: "success" | "warn" | "danger"; icon: React.ElementType; textTone: string }
> = {
  passed: { tone: "success", icon: CircleCheck, textTone: "text-success" },
  warning: { tone: "warn", icon: TriangleAlert, textTone: "text-warn" },
  failed: { tone: "danger", icon: CircleX, textTone: "text-danger" },
};

/**
 * Local Security & Privacy Governance (Section 62/63, TASK-SEC-020..027, TASK-SEC-TEST-001..010).
 *
 * Opened through `useSecurityStore().isModalOpen`; five tabs: credentials store (OS keychain),
 * secret scanner / redaction preview, child-process environment filter, privacy guards and the
 * in-app adversarial security audit suite. Every id used by the E2E suite is kept.
 */
export const SecurityGovernanceModal: React.FC<SecurityGovernanceModalProps> = ({ onClose }) => {
  const {
    settings,
    credentials,
    scanMatches,
    scanRedactedText,
    hasScanSecrets,
    envFilterResult,
    isModalOpen,
    activeTab,
    isLoading,
    error,
    successMessage,
    loadSettings,
    updateSettings,
    loadCredentials,
    setCredential,
    deleteCredential,
    scanSecrets,
    filterEnvironmentPreview,
    auditReport,
    isAuditing,
    runAuditSuite,
    setModalOpen,
    setActiveTab,
    clearMessages,
  } = useSecurityStore();

  // Local state for forms
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [scanInput, setScanInput] = useState("");
  const [envJsonInput, setEnvJsonInput] = useState(
    JSON.stringify(
      {
        PATH: "/usr/bin:/bin",
        USER: "engineer",
        AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        GITHUB_TOKEN: "ghp_1234567890abcdef1234567890abcdef1234",
        NODE_OPTIONS: "--require /malicious.js",
      },
      null,
      2,
    ),
  );
  const [strictEnv, setStrictEnv] = useState(false);

  // Privacy form local state
  const [clipboardEnabled, setClipboardEnabled] = useState(settings.clipboardProtectionEnabled);
  const [notificationEnabled, setNotificationEnabled] = useState(settings.notificationPrivacyEnabled);
  const [retentionDays, setRetentionDays] = useState(settings.crashDumpRetentionDays);

  useEffect(() => {
    if (isModalOpen) {
      void loadSettings();
      void loadCredentials();
    }
  }, [isModalOpen, loadSettings, loadCredentials]);

  useEffect(() => {
    setClipboardEnabled(settings.clipboardProtectionEnabled);
    setNotificationEnabled(settings.notificationPrivacyEnabled);
    setRetentionDays(settings.crashDumpRetentionDays);
  }, [settings]);

  const envJsonError = useMemo<string | null>(() => {
    try {
      const parsed: unknown = JSON.parse(envJsonInput);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "Environment must be a JSON object of KEY: value pairs.";
      return null;
    } catch {
      return "Invalid JSON — fix the syntax before running the filter.";
    }
  }, [envJsonInput]);

  if (!isModalOpen) return null;

  const handleClose = () => {
    clearMessages();
    setModalOpen(false);
    onClose?.();
  };

  const handleSaveCredential = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKey.trim() || !newValue.trim()) return;
    const ok = await setCredential(newKey.trim(), newValue.trim());
    if (ok) {
      setNewKey("");
      setNewValue("");
    }
  };

  const handleDeleteCredential = async (key: string) => {
    await deleteCredential(key);
  };

  const handleRunScan = async () => {
    await scanSecrets(scanInput);
  };

  const handleRunEnvFilter = async () => {
    try {
      const parsed = JSON.parse(envJsonInput) as Record<string, string>;
      await filterEnvironmentPreview(parsed, strictEnv);
    } catch {
      // JSON parse error handled gracefully
    }
  };

  const handleSavePrivacy = async () => {
    await updateSettings({
      clipboardProtectionEnabled: clipboardEnabled,
      notificationPrivacyEnabled: notificationEnabled,
      crashDumpRetentionDays: retentionDays,
    });
  };

  const hasScanned = scanRedactedText.length > 0 || scanMatches.length > 0;
  const overallSpec = auditReport ? AUDIT_STATUS_SPEC[auditReport.overallStatus] : null;
  const OverallIcon = overallSpec?.icon ?? null;

  return (
    <Dialog
      open={isModalOpen}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <DialogContent
        size="xl"
        hideClose
        data-testid="security-governance-modal"
        aria-describedby="security-governance-desc"
        className="h-[min(760px,calc(100vh-48px))]"
      >
        {/* Header */}
        <DialogHeader className="flex-row items-center gap-3 pr-4">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface-raised text-success">
            <ShieldCheck className="size-4" aria-hidden="true" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <DialogTitle>Local Security &amp; Privacy Governance</DialogTitle>
            <DialogDescription id="security-governance-desc">OS Keychain Storage · Process Hardening · Secret Redaction</DialogDescription>
          </div>
          <Tooltip content="Close" shortcut="Esc">
            <Button
              variant="ghost"
              size="icon-sm"
              data-testid="security-modal-close-btn"
              aria-label="Close security governance"
              onClick={handleClose}
            >
              <X />
            </Button>
          </Tooltip>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={(value) => setActiveTab(value as SecurityTab)}
          className="flex min-h-0 flex-1 flex-col"
        >
          {/* Tab Navigation */}
          <TabsList
            appearance="line"
            aria-label="Security governance sections"
            className="h-9 w-full shrink-0 justify-start overflow-x-auto border-b border-border-subtle bg-surface-raised px-2"
          >
            <TabsTrigger value="credentials" data-testid="tab-credentials">
              <KeyRound className="size-3.5" aria-hidden="true" />
              Credentials Store ({credentials.length})
            </TabsTrigger>
            <TabsTrigger value="scanner" data-testid="tab-scanner">
              <ScanSearch className="size-3.5" aria-hidden="true" />
              Secret Scanner
            </TabsTrigger>
            <TabsTrigger value="env-filter" data-testid="tab-env-filter">
              <SlidersHorizontal className="size-3.5" aria-hidden="true" />
              Environment Filter
            </TabsTrigger>
            <TabsTrigger value="privacy" data-testid="tab-privacy">
              <LockKeyhole className="size-3.5" aria-hidden="true" />
              Privacy &amp; Guards
            </TabsTrigger>
            <TabsTrigger value="audit" data-testid="tab-audit">
              <ShieldAlert className="size-3.5" aria-hidden="true" />
              Security Audit Suite
            </TabsTrigger>
          </TabsList>

          {/* Notifications Bar */}
          {error ? (
            <div
              data-testid="security-error-msg"
              role="alert"
              className="flex shrink-0 items-center gap-2 border-b border-border-subtle bg-danger-bg px-4 py-1.5 text-sm text-danger animate-slide-down"
            >
              <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{error}</span>
              <Button variant="ghost" size="icon-sm" aria-label="Dismiss error" onClick={clearMessages}>
                <X />
              </Button>
            </div>
          ) : null}
          {successMessage ? (
            <div
              data-testid="security-success-msg"
              role="status"
              className="flex shrink-0 items-center gap-2 border-b border-border-subtle bg-success-bg px-4 py-1.5 text-sm text-success animate-slide-down"
            >
              <CircleCheck className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{successMessage}</span>
              <Button variant="ghost" size="icon-sm" aria-label="Dismiss message" onClick={clearMessages}>
                <X />
              </Button>
            </div>
          ) : null}

          {/* Content Body */}
          <div className="min-h-0 flex-1 overflow-y-auto bg-surface-base px-4 py-3">
            {/* TAB 1: CREDENTIALS STORE */}
            <TabsContent value="credentials" className="flex flex-col gap-4">
              <section className="flex flex-col gap-2" aria-labelledby="security-add-credential-title">
                <h3 id="security-add-credential-title" className="text-heading">
                  Add Secure Credential (OS DPAPI / Keychain)
                </h3>
                <form onSubmit={handleSaveCredential} className="flex flex-wrap items-center gap-2">
                  <Input
                    data-testid="credential-key-input"
                    type="text"
                    size="sm"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label="Credential key identifier"
                    placeholder="Key Identifier (e.g. openai.apiKey)"
                    value={newKey}
                    onChange={(e) => setNewKey(e.target.value)}
                    disabled={isLoading}
                    className="min-w-[180px] flex-1 font-mono"
                  />
                  <Input
                    data-testid="credential-value-input"
                    type="password"
                    size="sm"
                    autoComplete="new-password"
                    aria-label="Credential secret value"
                    placeholder="Secret value"
                    value={newValue}
                    onChange={(e) => setNewValue(e.target.value)}
                    disabled={isLoading}
                    className="min-w-[180px] flex-1"
                  />
                  <Button
                    data-testid="save-credential-btn"
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={isLoading || !newKey.trim() || !newValue.trim()}
                  >
                    <KeyRound /> Save Credential
                  </Button>
                </form>
                <FieldHint>Values go straight to the OS keychain and are never shown again in the app.</FieldHint>
              </section>

              <Separator />

              <section className="flex flex-col gap-1.5" aria-labelledby="security-stored-credentials-title">
                <h4 id="security-stored-credentials-title" className="text-heading">
                  Stored Credentials ({credentials.length})
                </h4>
                {isLoading && credentials.length === 0 ? (
                  <SkeletonRows rows={3} className="p-0" />
                ) : credentials.length === 0 ? (
                  <EmptyState
                    compact
                    data-testid="no-credentials-msg"
                    icon={<Inbox />}
                    title="No credentials stored"
                    description="No credentials stored yet. Credentials are encrypted at rest using OS safeStorage."
                  />
                ) : (
                  <ul className="flex flex-col rounded-md border border-border-subtle" aria-label="Stored credentials">
                    {credentials.map((item) => (
                      <li
                        key={item.key}
                        data-testid={`credential-item-${item.key}`}
                        className="flex items-center gap-3 border-b border-border-subtle px-3 py-2 transition-ui last:border-b-0 hover:bg-surface-hover"
                      >
                        <FileKey2 className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate font-mono text-sm font-medium text-fg">{item.key}</span>
                          <span className="flex flex-wrap items-center gap-1.5 text-2xs text-fg-subtle">
                            <span>Storage:</span>
                            <Badge tone={item.source === "os_keychain" ? "success" : "warn"} size="sm">
                              {item.source === "os_keychain" ? "Hardware DPAPI/Keychain" : "AES-256-GCM Fallback"}
                            </Badge>
                            <span>·</span>
                            <span className="font-mono tabular-nums">Added: {new Date(item.storedAt).toLocaleDateString()}</span>
                          </span>
                        </div>
                        <Button
                          variant="danger"
                          size="xs"
                          className="ml-auto"
                          data-testid={`delete-credential-${item.key}`}
                          aria-label={`Delete credential ${item.key}`}
                          disabled={isLoading}
                          onClick={() => void handleDeleteCredential(item.key)}
                        >
                          <Trash2 /> Delete
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </TabsContent>

            {/* TAB 2: SECRET SCANNER */}
            <TabsContent value="scanner" className="flex flex-col gap-3">
              <p className="text-sm text-fg-muted">
                Test detection and redaction of AWS keys, GitHub tokens, Slack hooks, PEM private keys, and database URLs.
              </p>
              <Textarea
                data-testid="secret-scanner-input"
                rows={5}
                spellCheck={false}
                aria-label="Text to scan for secrets"
                placeholder="Paste code snippet, commit message, or configuration text containing potential secrets..."
                value={scanInput}
                onChange={(e) => setScanInput(e.target.value)}
                disabled={isLoading}
                className="font-mono text-sm"
              />
              <div className="flex justify-end">
                <Button
                  data-testid="scan-secrets-btn"
                  variant="primary"
                  size="sm"
                  onClick={() => void handleRunScan()}
                  disabled={isLoading || !scanInput.trim()}
                  loading={isLoading}
                >
                  <ScanSearch /> Scan for Secrets
                </Button>
              </div>

              {scanMatches.length > 0 ? (
                <div className="flex flex-col gap-2 animate-fade-in">
                  <h4 className="text-heading text-danger">Detected Secrets ({scanMatches.length})</h4>
                  <ul data-testid="scan-matches-list" className="flex flex-col rounded-md border border-border-subtle" aria-label="Detected secrets">
                    {scanMatches.map((m, idx) => (
                      <li
                        key={idx}
                        className="flex items-center gap-2 border-b border-border-subtle px-3 py-1.5 text-sm last:border-b-0"
                      >
                        <ShieldAlert className="size-3.5 shrink-0 text-danger" aria-hidden="true" />
                        <span className="font-mono font-semibold text-fg">{m.secretType}</span>
                        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg-subtle">{m.maskedPreview}</span>
                        <Badge tone={m.riskLevel === "critical" ? "danger" : "warn"}>{sentenceCase(m.riskLevel)}</Badge>
                      </li>
                    ))}
                  </ul>

                  <h4 className="mt-1 text-heading">Redacted Output Preview</h4>
                  <pre
                    data-testid="redacted-preview-box"
                    className="m-0 max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border-subtle bg-surface-sunken p-3 font-mono text-xs text-success"
                  >
                    {scanRedactedText}
                  </pre>
                </div>
              ) : hasScanned && !hasScanSecrets ? (
                <EmptyState
                  compact
                  icon={<ShieldCheck />}
                  title="No secrets detected"
                  description="The scanned text did not match any known credential, token, or private key pattern."
                />
              ) : (
                <EmptyState
                  compact
                  icon={<ScanSearch />}
                  title="Nothing scanned yet"
                  description="Paste text above and run the scanner to preview detection and redaction."
                />
              )}
            </TabsContent>

            {/* TAB 3: ENVIRONMENT FILTER */}
            <TabsContent value="env-filter" className="flex flex-col gap-3">
              <p className="text-sm text-fg-muted">
                All child processes, tools, and terminals run through the Environment Filter to strip cloud credentials and execution-hijacking variables.
              </p>
              <Textarea
                data-testid="env-filter-input"
                rows={6}
                spellCheck={false}
                aria-label="Environment variables JSON"
                invalid={envJsonError !== null}
                value={envJsonInput}
                onChange={(e) => setEnvJsonInput(e.target.value)}
                disabled={isLoading}
                className="font-mono text-sm"
              />
              {envJsonError ? <FieldError>{envJsonError}</FieldError> : null}
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="env-filter-strict-checkbox"
                    data-testid="env-filter-strict-checkbox"
                    checked={strictEnv}
                    onCheckedChange={(checked) => setStrictEnv(checked === true)}
                    disabled={isLoading}
                  />
                  <Label htmlFor="env-filter-strict-checkbox" className="cursor-pointer select-none">
                    Strict Mode (Allow only known safe OS variables)
                  </Label>
                </div>
                <Button
                  data-testid="run-env-filter-btn"
                  variant="primary"
                  size="sm"
                  className="ml-auto"
                  onClick={() => void handleRunEnvFilter()}
                  disabled={isLoading || envJsonError !== null}
                >
                  <SlidersHorizontal /> Test Environment Filter
                </Button>
              </div>

              {envFilterResult ? (
                <div className="flex flex-col gap-3 animate-fade-in">
                  <div className="grid grid-cols-2 gap-2">
                    <div data-testid="env-filtered-count" className="flex flex-col gap-0.5 rounded-md border border-border-subtle bg-surface-sunken px-3 py-2">
                      <span className="text-heading">Variables Removed</span>
                      <span className="font-mono text-xl font-semibold tabular-nums text-danger">{envFilterResult.filteredCount}</span>
                    </div>
                    <div data-testid="env-safe-count" className="flex flex-col gap-0.5 rounded-md border border-border-subtle bg-surface-sunken px-3 py-2">
                      <span className="text-heading">Safe Variables Kept</span>
                      <span className="font-mono text-xl font-semibold tabular-nums text-success">{envFilterResult.safeKeys.length}</span>
                    </div>
                  </div>

                  <h4 className="text-heading text-danger">Stripped Keys:</h4>
                  <div
                    data-testid="env-removed-keys"
                    className="flex flex-wrap gap-1 rounded-md border border-border-subtle bg-surface-sunken p-2 font-mono text-xs text-danger"
                  >
                    {envFilterResult.removedKeys.length > 0 ? (
                      envFilterResult.removedKeys.map((key) => (
                        <Badge key={key} tone="danger" className="font-mono normal-case tracking-normal">
                          {key}
                        </Badge>
                      ))
                    ) : (
                      <span className="text-fg-subtle">None</span>
                    )}
                  </div>
                </div>
              ) : (
                <EmptyState
                  compact
                  icon={<SlidersHorizontal />}
                  title="Filter not run"
                  description="Run the filter to see which variables would be stripped before a child process starts."
                />
              )}
            </TabsContent>

            {/* TAB 4: PRIVACY & PROTECTION */}
            <TabsContent value="privacy" className="flex flex-col gap-1">
              <ul className="flex flex-col rounded-md border border-border-subtle" aria-label="Privacy guards">
                {/* Clipboard Protection */}
                <li className="flex items-center gap-3 border-b border-border-subtle px-3 py-2.5">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <Label htmlFor="toggle-clipboard-protection" className="text-sm font-medium text-fg">
                      Clipboard Exfiltration Protection
                    </Label>
                    <span className="text-xs text-fg-muted">
                      Prevents background clipboard sniffing and blocks agents from copying SSH keys or tokens.
                    </span>
                  </div>
                  <Switch
                    id="toggle-clipboard-protection"
                    data-testid="toggle-clipboard-protection"
                    checked={clipboardEnabled}
                    onCheckedChange={setClipboardEnabled}
                    disabled={isLoading}
                    aria-label="Clipboard Exfiltration Protection"
                  />
                </li>

                {/* Notification Privacy */}
                <li className="flex items-center gap-3 border-b border-border-subtle px-3 py-2.5">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <Label htmlFor="toggle-notification-privacy" className="text-sm font-medium text-fg">
                      Notification Lock-Screen Privacy
                    </Label>
                    <span className="text-xs text-fg-muted">
                      Sanitizes OS notification banners, masking credentials and code snippets on lock screens.
                    </span>
                  </div>
                  <Switch
                    id="toggle-notification-privacy"
                    data-testid="toggle-notification-privacy"
                    checked={notificationEnabled}
                    onCheckedChange={setNotificationEnabled}
                    disabled={isLoading}
                    aria-label="Notification Lock-Screen Privacy"
                  />
                </li>

                {/* Crash Dump Retention */}
                <li className="flex items-center gap-3 px-3 py-2.5">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <Label htmlFor="input-crash-retention-days" className="text-sm font-medium text-fg">
                      Crash Dump Auto-Pruning Retention (Days)
                    </Label>
                    <span className="text-xs text-fg-muted">
                      Crash dumps older than this threshold are purged automatically (default 7 days).
                    </span>
                  </div>
                  <Input
                    id="input-crash-retention-days"
                    data-testid="input-crash-retention-days"
                    type="number"
                    size="sm"
                    min={1}
                    max={90}
                    value={retentionDays}
                    onChange={(e) => setRetentionDays(Number(e.target.value) || 7)}
                    disabled={isLoading}
                    className="w-20 text-right font-mono tabular-nums"
                  />
                </li>
              </ul>

              <div className="mt-2 flex justify-end">
                <Button
                  data-testid="save-privacy-settings-btn"
                  variant="primary"
                  size="sm"
                  onClick={() => void handleSavePrivacy()}
                  disabled={isLoading}
                  loading={isLoading}
                >
                  <LockKeyhole /> Save Privacy Settings
                </Button>
              </div>
            </TabsContent>

            {/* Tab 5: Security Audit Suite */}
            <TabsContent value="audit" className="flex flex-col gap-3">
              <div className="flex flex-wrap items-start gap-3">
                <div className="flex min-w-[240px] flex-1 flex-col gap-1">
                  <h3 className="text-sm font-medium text-fg">Automated adversarial security audit</h3>
                  <p className="text-xs text-fg-muted">
                    Executes multi-vector boundary validation across Electron hardening, IPC schemas, path traversal, symlink escapes, shell injection, SSRF, cross-tenant isolation, prompt boundaries, secret exfiltration, and MCP capabilities.
                  </p>
                </div>
                <Button
                  data-testid="run-audit-suite-btn"
                  variant="primary"
                  size="sm"
                  onClick={() => void runAuditSuite()}
                  disabled={isAuditing}
                  loading={isAuditing}
                >
                  {isAuditing ? null : <Play />}
                  {isAuditing ? "Auditing In Progress..." : "Run Comprehensive Audit"}
                </Button>
              </div>

              {isAuditing && !auditReport ? (
                <SkeletonRows rows={10} className="rounded-md border border-border-subtle" />
              ) : auditReport ? (
                <div className={cn("flex flex-col gap-2 animate-fade-in", isAuditing && "opacity-60")} aria-busy={isAuditing || undefined}>
                  <div className="flex flex-wrap items-center gap-2 rounded-md border border-border-subtle bg-surface-sunken px-3 py-2 text-sm text-fg">
                    <span>Overall Audit Result:</span>
                    <Badge data-testid="audit-overall-status" tone={overallSpec?.tone ?? "neutral"}>
                      {OverallIcon ? <OverallIcon aria-hidden="true" /> : null}
                      {sentenceCase(auditReport.overallStatus)}
                    </Badge>
                    <span className="ml-auto font-mono text-2xs tabular-nums text-fg-subtle">
                      Passed: {auditReport.passedVectors} / {auditReport.totalVectors} Vectors · {new Date(auditReport.timestamp).toLocaleTimeString()}
                    </span>
                  </div>

                  <ul
                    data-testid="audit-vectors-list"
                    className="flex flex-col rounded-md border border-border-subtle"
                    aria-label="Security audit vectors"
                  >
                    {auditReport.vectors.map((vec) => {
                      const spec = AUDIT_STATUS_SPEC[vec.status];
                      const Icon = spec.icon;
                      return (
                        <li
                          key={vec.vectorId}
                          data-testid={`audit-vector-item-${vec.vectorId}`}
                          className="flex items-start gap-2.5 border-b border-border-subtle px-3 py-2 transition-ui last:border-b-0 hover:bg-surface-hover"
                        >
                          <Icon className={cn("mt-0.5 size-3.5 shrink-0", spec.textTone)} aria-hidden="true" />
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono text-2xs font-semibold tabular-nums text-info">{vec.vectorId}</span>
                              <span className="text-sm font-medium text-fg">{vec.name}</span>
                              <span className="font-mono text-2xs tabular-nums text-fg-subtle">({vec.testCount} tests)</span>
                            </div>
                            <span className="text-xs text-fg-muted">{vec.details}</span>
                          </div>
                          <Badge data-testid={`audit-vector-status-${vec.vectorId}`} tone={spec.tone} className="ml-auto shrink-0">
                            {sentenceCase(vec.status)}
                          </Badge>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : (
                <EmptyState
                  compact
                  icon={<ShieldAlert />}
                  title="No audit run yet"
                  description="Run the comprehensive audit to validate all ten architectural security vectors in-process."
                />
              )}
            </TabsContent>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
};
