'use client';

import { useState } from 'react';
import semverValid from 'semver/functions/valid';
import { useLocale, interpolate } from '@/lib/i18n';
import type { Translations } from '@/lib/i18n';
import { ConfirmModal } from '@/components/ConfirmModal';
import { LocalDate } from '@/components/LocalDate';

type PolicyType = 'LICENSE_DENY' | 'LICENSE_ALLOW_ONLY' | 'CVE_MIN_SEVERITY' | 'DEPENDENCY_MAX_AGE' | 'DEPENDENCY_MIN_VERSION';
type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';

interface Policy {
  id: string;
  name: string;
  type: PolicyType;
  severity: Severity;
  rule: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
}

interface PolicyListProps {
  initialPolicies: Policy[];
}

function policyTypeLabel(type: PolicyType, t: Translations): string {
  switch (type) {
    case 'LICENSE_DENY': return t['policy.type.licenseDeny'];
    case 'LICENSE_ALLOW_ONLY': return t['policy.type.licenseAllow'];
    case 'CVE_MIN_SEVERITY': return t['policy.type.cveSeverity'];
    case 'DEPENDENCY_MAX_AGE': return t['policy.type.maxAge'];
    case 'DEPENDENCY_MIN_VERSION': return t['policy.type.minVersion'];
  }
}

const POLICY_TYPE_STYLES: Record<PolicyType, string> = {
  LICENSE_DENY: 'bg-red-950/50 text-red-400 border-red-900/50',
  LICENSE_ALLOW_ONLY: 'bg-emerald-950/50 text-emerald-400 border-emerald-900/50',
  CVE_MIN_SEVERITY: 'bg-orange-950/50 text-orange-400 border-orange-900/50',
  DEPENDENCY_MAX_AGE: 'bg-blue-950/50 text-blue-400 border-blue-900/50',
  DEPENDENCY_MIN_VERSION: 'bg-purple-950/50 text-purple-400 border-purple-900/50',
};

const SEVERITY_STYLES: Record<Severity, string> = {
  CRITICAL: 'bg-red-950/60 text-red-400 border-red-900/50',
  HIGH: 'bg-orange-950/60 text-orange-400 border-orange-900/50',
  MEDIUM: 'bg-yellow-950/60 text-yellow-400 border-yellow-900/50',
  LOW: 'bg-blue-950/60 text-blue-400 border-blue-900/50',
  UNKNOWN: 'bg-gray-800 text-gray-400 border-gray-700',
};

const SEVERITY_OPTIONS: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];

interface FormState {
  name: string;
  type: PolicyType;
  severity: Severity;
  deniedLicenses: string;
  allowedLicenses: string;
  minSeverity: Severity;
  maxAgeDays: string;
  minVersionPackage: string;
  minVersion: string;
}

const DEFAULT_FORM: FormState = {
  name: '',
  type: 'LICENSE_DENY',
  severity: 'HIGH',
  deniedLicenses: '',
  allowedLicenses: '',
  minSeverity: 'HIGH',
  maxAgeDays: '365',
  minVersionPackage: '',
  minVersion: '',
};

function buildRule(form: FormState): Record<string, unknown> {
  switch (form.type) {
    case 'LICENSE_DENY':
      return { deniedLicenses: form.deniedLicenses.split(',').map((s) => s.trim()).filter(Boolean) };
    case 'LICENSE_ALLOW_ONLY':
      return { allowedLicenses: form.allowedLicenses.split(',').map((s) => s.trim()).filter(Boolean) };
    case 'CVE_MIN_SEVERITY':
      return { minSeverity: form.minSeverity };
    case 'DEPENDENCY_MAX_AGE':
      return { maxAgeDays: parseInt(form.maxAgeDays, 10) };
    case 'DEPENDENCY_MIN_VERSION':
      return { package: form.minVersionPackage.trim(), minVersion: form.minVersion.trim() };
  }
}

export function PolicyList({ initialPolicies }: PolicyListProps) {
  const { t } = useLocale();
  const [policies, setPolicies] = useState<Policy[]>(initialPolicies);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<FormState>(DEFAULT_FORM);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);

  const handleToggle = async (policy: Policy) => {
    try {
      const res = await fetch(`/api/policies/${policy.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !policy.enabled }),
      });
      if (!res.ok) throw new Error(t['policy.error.update']);
      const data = (await res.json()) as { policy: Policy };
      setPolicies((prev) => prev.map((p) => (p.id === policy.id ? data.policy : p)));
    } catch (err) {
      setError(err instanceof Error ? err.message : t['policy.error.unknown']);
    }
  };

  const handleDelete = async (policyId: string) => {
    setDeleteConfirmId(null);
    try {
      const res = await fetch(`/api/policies/${policyId}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(t['policy.error.delete']);
      setPolicies((prev) => prev.filter((p) => p.id !== policyId));
    } catch (err) {
      setError(err instanceof Error ? err.message : t['policy.error.unknown']);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim()) {
      setError(t['policy.form.required']);
      return;
    }
    if (form.type === 'DEPENDENCY_MIN_VERSION') {
      const pkg = form.minVersionPackage.trim();
      const minVersion = form.minVersion.trim();
      if (!pkg || !semverValid(minVersion)) {
        setError(t['policy.form.minVersionInvalid']);
        return;
      }
    }

    setSaving(true);
    setError(null);

    try {
      const res = await fetch('/api/policies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name,
          type: form.type,
          severity: form.severity,
          rule: buildRule(form),
        }),
      });

      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        throw new Error(data.error ?? t['policy.error.save']);
      }

      const data = (await res.json()) as { policy: Policy };
      setPolicies((prev) => [data.policy, ...prev]);
      setForm(DEFAULT_FORM);
      setShowForm(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t['policy.error.unknown']);
    } finally {
      setSaving(false);
    }
  };

  const inputCls = 'w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-400 focus:outline-none focus:border-blue-500 transition-colors';
  const labelCls = 'block text-xs font-medium text-gray-400 mb-1.5';

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold text-white">{t['policy.title']}</h1>
          <p className="text-sm text-gray-400 mt-0.5">
            {t['policy.subtitle']}
          </p>
        </div>
        <button
          onClick={() => setShowForm((v) => !v)}
          className="px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 transition-colors"
        >
          {showForm ? t['policy.cancel'] : t['policy.new']}
        </button>
      </div>

      {/* Error */}
      {error && (
        <div className="bg-red-950/50 border border-red-900/50 text-red-400 text-sm rounded-lg px-4 py-3 flex items-center justify-between">
          {error}
          <button onClick={() => setError(null)} className="inline-flex items-center justify-center min-h-6 min-w-6 text-red-500 hover:text-red-300 ml-3">
            &times;
          </button>
        </div>
      )}

      {/* Create form */}
      {showForm && (
        <div className="bg-gray-900 rounded-lg border border-gray-800 p-5">
          <h2 className="text-sm font-medium text-gray-400 mb-4">{t['policy.create']}</h2>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="policy-form-name" className={labelCls}>{t['policy.form.name']}</label>
              <input
                id="policy-form-name"
                type="text"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder={t['policy.form.nameExample']}
                className={inputCls}
                required
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label htmlFor="policy-form-type" className={labelCls}>{t['policy.form.type']}</label>
                <select
                  id="policy-form-type"
                  value={form.type}
                  onChange={(e) => setForm((f) => ({ ...f, type: e.target.value as PolicyType }))}
                  className={inputCls}
                >
                  {(Object.keys(POLICY_TYPE_STYLES) as PolicyType[]).map((pt) => (
                    <option key={pt} value={pt}>{policyTypeLabel(pt, t)}</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="policy-form-severity" className={labelCls}>{t['policy.form.severity']}</label>
                <select
                  id="policy-form-severity"
                  value={form.severity}
                  onChange={(e) => setForm((f) => ({ ...f, severity: e.target.value as Severity }))}
                  className={inputCls}
                >
                  {SEVERITY_OPTIONS.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </div>
            </div>

            {form.type === 'LICENSE_DENY' && (
              <div>
                <label htmlFor="policy-form-denied-licenses" className={labelCls}>{t['policy.form.deniedLicenses']}</label>
                <textarea
                  id="policy-form-denied-licenses"
                  value={form.deniedLicenses}
                  onChange={(e) => setForm((f) => ({ ...f, deniedLicenses: e.target.value }))}
                  placeholder={t['policy.form.deniedExample']}
                  rows={2}
                  className={`${inputCls} font-mono`}
                />
              </div>
            )}

            {form.type === 'LICENSE_ALLOW_ONLY' && (
              <div>
                <label htmlFor="policy-form-allowed-licenses" className={labelCls}>{t['policy.form.allowedLicenses']}</label>
                <textarea
                  id="policy-form-allowed-licenses"
                  value={form.allowedLicenses}
                  onChange={(e) => setForm((f) => ({ ...f, allowedLicenses: e.target.value }))}
                  placeholder={t['policy.form.allowedExample']}
                  rows={2}
                  className={`${inputCls} font-mono`}
                />
              </div>
            )}

            {form.type === 'CVE_MIN_SEVERITY' && (
              <div>
                <label htmlFor="policy-form-min-severity" className={labelCls}>{t['policy.form.minSeverity']}</label>
                <select
                  id="policy-form-min-severity"
                  value={form.minSeverity}
                  onChange={(e) => setForm((f) => ({ ...f, minSeverity: e.target.value as Severity }))}
                  className={inputCls}
                >
                  {SEVERITY_OPTIONS.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </div>
            )}

            {form.type === 'DEPENDENCY_MAX_AGE' && (
              <div>
                <label htmlFor="policy-form-max-age" className={labelCls}>{t['policy.form.maxAge']}</label>
                <input
                  id="policy-form-max-age"
                  type="number"
                  min={1}
                  value={form.maxAgeDays}
                  onChange={(e) => setForm((f) => ({ ...f, maxAgeDays: e.target.value }))}
                  placeholder="365"
                  className={inputCls}
                />
              </div>
            )}

            {form.type === 'DEPENDENCY_MIN_VERSION' && (
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label htmlFor="policy-form-min-version-package" className={labelCls}>{t['policy.form.minVersionPackage']}</label>
                  <input
                    id="policy-form-min-version-package"
                    type="text"
                    value={form.minVersionPackage}
                    onChange={(e) => setForm((f) => ({ ...f, minVersionPackage: e.target.value }))}
                    placeholder="postcss"
                    className={`${inputCls} font-mono`}
                  />
                </div>
                <div>
                  <label htmlFor="policy-form-min-version" className={labelCls}>{t['policy.form.minVersion']}</label>
                  <input
                    id="policy-form-min-version"
                    type="text"
                    value={form.minVersion}
                    onChange={(e) => setForm((f) => ({ ...f, minVersion: e.target.value }))}
                    placeholder="8.5.18"
                    className={`${inputCls} font-mono`}
                  />
                </div>
              </div>
            )}

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => { setShowForm(false); setForm(DEFAULT_FORM); }}
                className="px-4 py-2 text-sm text-gray-400 hover:text-gray-200 hover:bg-gray-800 rounded-lg transition-colors"
              >
                {t['policy.cancel']}
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 text-sm text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
              >
                {saving ? t['policy.form.saving'] : t['policy.form.save']}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Policy list */}
      {policies.length === 0 ? (
        <div className="text-center py-16 bg-gray-900 rounded-lg border border-gray-800">
          <p className="text-gray-400 text-sm">{t['policy.empty']}</p>
          <p className="text-gray-400 text-xs mt-1">
            {t['policy.emptyDesc']}
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {policies.map((policy) => (
            <PolicyRow
              key={policy.id}
              policy={policy}
              onToggle={handleToggle}
              onDelete={(id) => setDeleteConfirmId(id)}
              t={t}
            />
          ))}
        </div>
      )}

      <ConfirmModal
        open={deleteConfirmId !== null}
        title={t['policy.delete']}
        message={t['policy.deleteConfirm']}
        confirmLabel={t['policy.delete']}
        cancelLabel={t['confirm.cancel']}
        onConfirm={() => { if (deleteConfirmId) void handleDelete(deleteConfirmId); }}
        onCancel={() => setDeleteConfirmId(null)}
        destructive
      />
    </div>
  );
}

interface PolicyRowProps {
  policy: Policy;
  onToggle: (policy: Policy) => void;
  onDelete: (id: string) => void;
  t: Translations;
}

function PolicyRow({ policy, onToggle, onDelete, t }: PolicyRowProps) {
  return (
    <div
      className={`flex items-center justify-between px-4 py-3 bg-gray-900 rounded-lg border ${
        policy.enabled ? 'border-gray-800' : 'border-gray-800/50 border-dashed'
      } hover:border-gray-700 transition-colors`}
    >
      <div className="flex items-center gap-3 flex-1 min-w-0">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span title={policy.name} className={`min-w-0 max-w-full font-medium text-sm break-words sm:break-normal sm:truncate ${policy.enabled ? 'text-gray-200' : 'text-gray-400'}`}>{policy.name}</span>
            <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-medium border ${POLICY_TYPE_STYLES[policy.type]}`}>
              {policyTypeLabel(policy.type, t)}
            </span>
            <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-medium border ${SEVERITY_STYLES[policy.severity]}`}>
              {policy.severity}
            </span>
          </div>
          <p className="text-xs text-gray-400 mt-0.5">
            <LocalDate value={policy.createdAt} kind="date" />
          </p>
        </div>
      </div>

      <div className="flex items-center gap-3 ml-4 shrink-0">
        <button
          type="button"
          onClick={() => onToggle(policy)}
          role="switch"
          aria-checked={policy.enabled}
          aria-label={interpolate(t['policy.toggleLabel'], { name: policy.name })}
          title={policy.enabled ? t['policy.disable'] : t['policy.enable']}
          className={`relative inline-flex h-6 w-10 items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-blue-500 ${
            policy.enabled ? 'bg-blue-600' : 'bg-gray-700'
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
              policy.enabled ? 'translate-x-5' : 'translate-x-1'
            }`}
          />
        </button>
        <button
          onClick={() => onDelete(policy.id)}
          title={t['policy.delete']}
          aria-label={`${t['policy.delete']}: ${policy.name}`}
          className="inline-flex items-center min-h-6 px-1 text-gray-400 hover:text-red-400 transition-colors text-xs"
        >
          {t['policy.delete']}
        </button>
      </div>
    </div>
  );
}
