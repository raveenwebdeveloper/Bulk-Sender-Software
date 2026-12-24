import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { io, type Socket } from 'socket.io-client';
import {
  BarChart3, Ban, Clock, Download, Eye, EyeOff, Home, Lock, LogOut, Mail,
  QrCode, RotateCcw, Send, ShieldCheck, Sparkles, FileText, Users, Zap,
} from 'lucide-react';
import { api } from './api.ts';
import { DICT, type Lang, type TDict } from './i18n.ts';
import type { AuditEvent, Campaign, CampaignTotals, Contact, Group, User } from './types.ts';

type Page = 'dashboard' | 'start' | 'report' | 'status' | 'rerun' | 'groups' | 'suppression' | 'qr' | 'admin' | 'logs';

const VALID_PAGES: Page[] = ['dashboard', 'start', 'report', 'status', 'rerun', 'groups', 'suppression', 'qr', 'admin', 'logs'];
const OWNER_ONLY_PAGES: Page[] = ['admin', 'logs'];
const PAGE_STORAGE_KEY = 'sw_page';

function readSavedPage(): Page {
  const hashPage = window.location.hash.replace(/^#\/?/, '') as Page;
  if (VALID_PAGES.includes(hashPage)) return hashPage;
  const stored = window.localStorage.getItem(PAGE_STORAGE_KEY) as Page;
  if (VALID_PAGES.includes(stored)) return stored;
  return 'dashboard';
}

function resolveAllowedPage(target: Page, role: User['role']): Page {
  if (OWNER_ONLY_PAGES.includes(target) && role !== 'owner') return 'dashboard';
  return target;
}

const COUNTRY_CODES = ['+91', '+1', '+44', '+61', '+86', '+81', '+49', '+33', '+971', '+966'];

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState<Page>(() => readSavedPage());
  const [lang, setLangState] = useState<Lang>(() => (localStorage.getItem('sw_lang') === 'hi' ? 'hi' : 'en'));
  const setLang = (l: Lang) => { setLangState(l); localStorage.setItem('sw_lang', l); };
  const [dark, setDark] = useState(false);
  const [socketLive, setSocketLive] = useState(false);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [lastCreated, setLastCreated] = useState<Campaign | null>(null);
  const [prefill, setPrefill] = useState<{ name?: string; message?: string; attachmentKey?: string | null; recipients?: { name: string; phone: string }[] } | null>(null);
  const [waState, setWaState] = useState<{ adapterMode: string; status: string; qrCode: string | null; phoneLabel: string | null } | null>(null);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const t = DICT[lang];
  const go = useCallback((next: Page) => {
    setPage(next);
    window.localStorage.setItem(PAGE_STORAGE_KEY, next);
    if (window.location.hash !== `#${next}`) window.location.hash = next;
  }, []);

  const notify = useCallback((kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => setToast(null), 4000);
  }, []);

  const loadCampaigns = useCallback(async () => {
    const r = await api<{ campaigns: Campaign[] }>('/campaigns');
    setCampaigns(r.campaigns);
  }, []);

  useEffect(() => { document.documentElement.classList.toggle('dark', dark); }, [dark]);

  useEffect(() => {
    api<{ user: User }>('/auth/me')
      .then((r) => {
        setUser(r.user);
        const safe = resolveAllowedPage(readSavedPage(), r.user.role);
        setPage(safe);
        window.localStorage.setItem(PAGE_STORAGE_KEY, safe);
        if (window.location.hash !== `#${safe}`) {
          window.history.replaceState(null, '', `#${safe}`);
        }
      })
      .catch(() => setUser(null))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    const onHash = () => {
      const next = window.location.hash.replace(/^#\/?/, '') as Page;
      if (!VALID_PAGES.includes(next)) return;
      const safe = user ? resolveAllowedPage(next, user.role) : next;
      setPage(safe);
      window.localStorage.setItem(PAGE_STORAGE_KEY, safe);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [user]);

  useEffect(() => {
    if (!user) return;
    loadCampaigns().catch(() => {});
    const sock: Socket = io({ withCredentials: true, path: '/socket.io' });
    sock.on('connect', () => setSocketLive(true));
    sock.on('disconnect', () => setSocketLive(false));
    sock.on('campaign:progress', (p: { campaignId: string; totals: CampaignTotals }) => {
      setCampaigns((prev) => prev.map((c) => (c.id === p.campaignId ? { ...c, totals: p.totals } : c)));
    });
    sock.on('wa:status', (s: { adapterMode: string; status: string; qrCode: string | null; phoneLabel: string | null }) => {
      setWaState(s);
    });
    return () => { sock.disconnect(); };
  }, [user, loadCampaigns]);

  if (loading) return <div style={{ padding: '3rem', textAlign: 'center' }}>{t.loading}</div>;
  if (!user) return <LoginScreen t={t} lang={lang} onLangChange={setLang} onAuthed={(u) => { setUser(u); go(resolveAllowedPage(readSavedPage(), u.role)); }} />;

  const isOwner = user.role === 'owner';
  const menu: { id: Page; label: string; icon: typeof Home; show: boolean }[] = ([
    { id: 'dashboard', label: t.dashboard, icon: Home, show: true },
    { id: 'report', label: t.report, icon: BarChart3, show: true },
    { id: 'status', label: t.status, icon: Clock, show: true },
    { id: 'rerun', label: t.rerun, icon: RotateCcw, show: true },
    { id: 'groups', label: t.contactGroups, icon: Users, show: true },
    { id: 'suppression', label: t.optOut, icon: Ban, show: true },
    { id: 'admin', label: t.adminDash, icon: ShieldCheck, show: isOwner },
    { id: 'logs', label: t.adminLogs, icon: FileText, show: isOwner },
  ] as { id: Page; label: string; icon: typeof Home; show: boolean }[]).filter((x) => x.show);

  return (
    <div className="sw-shell">
      <header className="sw-header">
        <div className="sw-header-inner">
          <h1>{t.brand}</h1>
          <button className="sw-create-btn" onClick={() => go('start')}>{t.createMessage}</button>
          <div className="sw-header-right">
            <button className="sw-dark-btn" onClick={() => setDark((d) => !d)} title="Toggle Dark Mode">🌙</button>
            <button className="sw-qr-btn" onClick={() => go('qr')}>{t.scanQR}</button>
          </div>
        </div>
      </header>

      <div className="sw-body">
        <aside className="sw-sidebar">
          <div className="sw-side-top">
            <select className="sw-lang" value={lang} onChange={(e) => setLang(e.target.value as Lang)}>
              <option value="en">English</option>
              <option value="hi">हिंदी</option>
            </select>
            <span style={{ fontSize: '0.75rem', opacity: 0.85 }}>{socketLive ? `● ${t.live}` : 'v1.0'}</span>
          </div>

          <nav className="sw-side-nav">
            {menu.map(({ id, label, icon: Icon }) => (
              <button key={id} className={`sw-nav-btn ${page === id ? 'active' : ''}`} onClick={() => go(id)}>
                <Icon size={17} /> {label}
              </button>
            ))}
          </nav>

          <div className="sw-side-foot">
            <button
              className="sw-logout-btn"
              onClick={async () => {
                await api('/auth/logout', { method: 'POST' }).catch(() => {});
                window.localStorage.removeItem(PAGE_STORAGE_KEY);
                window.history.replaceState(null, '', window.location.pathname);
                setPage('dashboard');
                setUser(null);
              }}
            >
              <LogOut size={16} /> {t.logout}
            </button>
          </div>
        </aside>

        <main className="sw-main">
          <div className="sw-content">
            {toast && <div className={`alert toast-fixed ${toast.kind}`}>{toast.text}</div>}

            {page === 'dashboard' && <DashboardView user={user} campaigns={campaigns} t={t} />}
            {page === 'start' && (
              <StartView
                t={t}
                prefill={prefill}
                onClearPrefill={() => setPrefill(null)}
                notify={notify}
                onCreated={(c) => { setPrefill(null); setLastCreated(c); loadCampaigns(); go('report'); }}
              />
            )}
            {page === 'report' && <ReportView t={t} campaign={lastCreated || campaigns[0] || null} onGoStatus={() => go('status')} />}
            {page === 'status' && <StatusView t={t} campaigns={campaigns} onRefresh={loadCampaigns} notify={notify} />}
            {page === 'rerun' && (
              <RerunView
                t={t}
                campaigns={campaigns}
                onRefresh={loadCampaigns}
                onReuse={(data) => { setPrefill(data); go('start'); }}
                notify={notify}
              />
            )}
            {page === 'groups' && <GroupsView t={t} notify={notify} />}
            {page === 'suppression' && <SuppressionView t={t} isOwner={isOwner} notify={notify} />}
            {page === 'qr' && <WhatsAppQRView t={t} liveState={waState} onState={setWaState} notify={notify} />}
            {page === 'admin' && isOwner && <AdminDashboardView t={t} currentUserId={user.id} notify={notify} />}
            {page === 'logs' && isOwner && <AdminLogsView t={t} />}
          </div>

          <AppFooter t={t} live={socketLive} />
        </main>
      </div>
    </div>
  );
}

/* Exact Login.jsx from software.zip */
/* Modern effective split-screen Login matching emerald brand + full English/Hindi support */
function LoginScreen({ t, lang, onLangChange, onAuthed }: {
  t: TDict; lang: Lang; onLangChange: (l: Lang) => void; onAuthed: (u: User) => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  return (
    <div className="login-page">
      <section className="login-hero">
        <div className="login-hero-brand">
          <div className="login-logo-badge"><Send size={22} color="#ffffff" /></div>
          <strong style={{ fontSize: '1.25rem', letterSpacing: '0.01em' }}>{t.brand}</strong>
        </div>

        <div>
          <h1>{lang === 'hi' ? 'स्मार्ट कैंपेन और WhatsApp ऑटोमेशन' : 'Smart Campaigns & WhatsApp Automation'}</h1>
          <p className="lead">
            {lang === 'hi'
              ? 'कॉन्टैक्ट ग्रुप, PDF/Excel इम्पोर्ट, लाइव QR लिंकिंग, वीडियो/PDF अटैचमेंट और रियल-टाइम रिपोर्ट्स — सब एक जगह।'
              : 'Manage contact groups, PDF/Excel imports, live QR pairing, video & PDF attachments, and real-time delivery analytics in one place.'}
          </p>
          <div className="login-features">
            <div className="login-feat"><QrCode size={18} color="#6ee7b7" /> {lang === 'hi' ? 'रियल WhatsApp QR लिंकिंग और लाइव स्टेटस' : 'Live WhatsApp QR Pairing & Socket Status'}</div>
            <div className="login-feat"><Zap size={18} color="#6ee7b7" /> {lang === 'hi' ? 'क्रैश-सेफ़ क्यू और फेल रीरन सपोर्ट' : 'Crash-Safe Queue & One-Click Rerun'}</div>
            <div className="login-feat"><ShieldCheck size={18} color="#6ee7b7" /> {lang === 'hi' ? 'ऑप्ट-आउट सुरक्षा और सुरक्षित लॉगिन' : 'Opt-Out Protection & Argon2id Security'}</div>
          </div>
        </div>

        <div className="login-hero-foot">
          {lang === 'hi' ? 'सुरक्षित HTTP-Only कुकी ऑथेंटिकेशन · PostgreSQL' : 'Secured with HTTP-Only Cookie Auth · PostgreSQL'}
        </div>
      </section>

      <section className="login-form-side">
        <div className="login-lang-corner">
          <select className="sw-lang" value={lang} onChange={(e) => onLangChange(e.target.value as Lang)}>
            <option value="en">English</option>
            <option value="hi">हिंदी</option>
          </select>
        </div>

        <form className="login-card" onSubmit={async (e: FormEvent) => {
          e.preventDefault(); setErr(''); setBusy(true);
          try { const r = await api<{ user: User }>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }); onAuthed(r.user); }
          catch (e) { setErr((e as Error).message); }
          finally { setBusy(false); }
        }}>
          <h2>{t.loginTitle}</h2>
          <p className="login-sub">
            {lang === 'hi' ? 'अपने डैशबोर्ड में प्रवेश करने के लिए लॉगिन करें' : 'Sign in to access your campaigns and analytics'}
          </p>

          {err && <div className="alert err">{err}</div>}

          <div className="login-field">
            <label>{t.email}</label>
            <div className="login-input-wrap">
              <span className="login-input-icon"><Mail size={16} /></span>
              <input className="login-input" type="email" placeholder="owner@bulksender.local" required value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
          </div>

          <div className="login-field">
            <label>{t.password}</label>
            <div className="login-input-wrap">
              <span className="login-input-icon"><Lock size={16} /></span>
              <input
                className="login-input"
                type={showPwd ? 'text' : 'password'}
                placeholder="••••••••"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button type="button" className="login-eye" onClick={() => setShowPwd((v) => !v)} aria-label="Toggle password">
                {showPwd ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </div>
          </div>

          <button className="login-btn" disabled={busy}>{busy ? t.loggingIn : t.loginBtn}</button>
        </form>

        <div className="login-footer-wrap">
          <div className="sw-credit-pill">
            <Sparkles size={14} className="sw-credit-icon" />
            <span>{t.designBy}</span>
            <strong>Raveen Poonia</strong>
          </div>
        </div>
      </section>
    </div>
  );
}

function AppFooter({ t, live }: { t: TDict; live: boolean }) {
  return (
    <footer className="sw-footer">
      <div className="sw-footer-line" aria-hidden="true" />
      <div className="sw-footer-inner">
        <div className="sw-footer-left">
          <span className={`sw-status-dot ${live ? 'is-live' : ''}`} title={live ? t.live : 'Offline'} />
          <span className="sw-footer-brand">{t.brand}</span>
          <span className="sw-footer-sep">•</span>
          <span className="sw-footer-copy">© {new Date().getFullYear()} {t.allRights}</span>
        </div>

        <div className="sw-credit-pill">
          <Sparkles size={14} className="sw-credit-icon" />
          <span>{t.designBy}</span>
          <strong>Raveen Poonia</strong>
        </div>
      </div>
    </footer>
  );
}

/* Exact Dashboard.jsx from software.zip (5 KPIs + Conversation Rate + Donut Pie + Bar Chart!) */
function DashboardView({ user, campaigns, t }: { user: User; campaigns: Campaign[]; t: TDict }) {
  const [days, setDays] = useState(1);
  const cutoff = Date.now() - days * 86_400_000;
  const scoped = campaigns.filter((c) => new Date(c.createdAt).getTime() >= cutoff);

  const stats = scoped.reduce((acc, c) => ({
    total: acc.total + (c.totals?.total ?? 0),
    sent: acc.sent + (c.totals?.sent ?? 0),
    skipped: acc.skipped + (c.totals?.skipped ?? 0),
    failed: acc.failed + (c.totals?.failed ?? 0),
    queued: acc.queued + (c.totals?.queued ?? 0),
  }), { total: 0, sent: 0, skipped: 0, failed: 0, queued: 0 });

  const pieTotal = stats.sent + stats.skipped + stats.queued + stats.failed || 1;
  const sentPct = (stats.sent / pieTotal) * 100;
  const skipPct = (stats.skipped / pieTotal) * 100;
  const qPct = (stats.queued / pieTotal) * 100;
  const barTotal = stats.total || stats.sent || 1;
  const rate = stats.total > 0 ? Math.round((stats.sent / stats.total) * 100) : 0;

  return (
    <>
      <div className="dash-top">
        <div>
          <h1>{t.dashboard} - {user.email}</h1>
          <p>{t.campaignStats}</p>
        </div>
        <div className="row">
          <button className={`day-btn ${days === 1 ? 'active' : ''}`} onClick={() => setDays(1)}>{t.today}</button>
          <button className={`day-btn ${days === 7 ? 'active' : ''}`} onClick={() => setDays(7)}>{t.days7}</button>
          <button className={`day-btn ${days === 30 ? 'active' : ''}`} onClick={() => setDays(30)}>{t.days30}</button>
        </div>
      </div>

      <div className="kpi-5">
        <div className="kpi-card"><p className="lbl">{t.totalMessages}</p><p className="val">{stats.total}</p></div>
        <div className="kpi-card"><p className="lbl">{t.sent}</p><p className="val t-emerald">{stats.sent}</p></div>
        <div className="kpi-card"><p className="lbl">{t.read}</p><p className="val t-yellow">{stats.skipped}</p></div>
        <div className="kpi-card"><p className="lbl">{t.unsent}</p><p className="val t-red">{stats.failed}</p></div>
        <div className="kpi-card"><p className="lbl">{t.replied}</p><p className="val t-purple">{stats.queued}</p></div>
      </div>

      <div className="white-card">
        <h2 style={{ margin: '0 0 0.4rem', fontSize: '1.05rem' }}>{t.convRate}</h2>
        <p style={{ margin: 0, fontSize: '2rem', fontWeight: 700 }} className="t-emerald">{rate}%</p>
        <p style={{ margin: '0.2rem 0 0', fontSize: '0.85rem', color: '#6b7280' }}>{t.deliveredOutOf}</p>
      </div>

      <div className="charts-2">
        <div className="white-card">
          <h3 style={{ marginTop: 0 }}>{t.distribution}</h3>
          <div className="pie-wrap">
            <div
              className="pie-ring"
              style={{
                background: stats.total === 0
                  ? '#e5e7eb'
                  : `conic-gradient(
                      #10b981 0% ${sentPct}%,
                      #eab308 ${sentPct}% ${sentPct + skipPct}%,
                      #8b5cf6 ${sentPct + skipPct}% ${sentPct + skipPct + qPct}%,
                      #ef4444 ${sentPct + skipPct + qPct}% 100%
                    )`,
              }}
            >
              <div className="pie-hole">
                <strong>{stats.total}</strong>
                <span>{t.total}</span>
              </div>
            </div>
          </div>
        </div>

        <div className="white-card">
          <h3 style={{ marginTop: 0 }}>{t.statsBreakdown}</h3>
          <Bar label={t.sent} value={stats.sent} max={barTotal} color="#10b981" />
          <Bar label={t.read} value={stats.skipped} max={barTotal} color="#eab308" />
          <Bar label={t.unsent} value={stats.failed} max={barTotal} color="#ef4444" />
          <Bar label={t.replied} value={stats.queued} max={barTotal} color="#8b5cf6" />
        </div>
      </div>
    </>
  );
}

function Bar({ label, value, max, color }: { label: string; value: number; max: number; color: string }) {
  const w = max > 0 ? Math.round((value / max) * 100) : 0;
  return (
    <div className="bar-row">
      <div className="bar-meta"><span>{label}</span><span>{value}</span></div>
      <div className="bar-track"><div className="bar-fill" style={{ width: `${w}%`, backgroundColor: color }} /></div>
    </div>
  );
}

/* Exact start.jsx structure (supports Image / Video / PDF / File up to 20 MB + prefill from Rerun + double-submit guard) */
function StartView({ t, prefill, onClearPrefill, notify, onCreated }: {
  t: TDict;
  prefill: { name?: string; message?: string; attachmentKey?: string | null; recipients?: { name: string; phone: string }[] } | null;
  onClearPrefill: () => void;
  notify: (k: 'ok' | 'err', m: string) => void;
  onCreated: (c: Campaign) => void;
}) {
  const [countryCode, setCountryCode] = useState('+91');
  const [cName, setCName] = useState('');
  const [cNum, setCNum] = useState('');
  const [recipients, setRecipients] = useState<{ name: string; phone: string }[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupId, setGroupId] = useState('');
  const [campaignName, setCampaignName] = useState('');
  const [message, setMessage] = useState('');
  const [attachmentKey, setAttachmentKey] = useState<string | null>(null);
  const [attachmentLabel, setAttachmentLabel] = useState('');
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);

  useEffect(() => { api<{ groups: Group[] }>('/groups').then((r) => setGroups(r.groups)).catch(() => {}); }, []);

  useEffect(() => {
    if (!prefill) return;
    if (prefill.name) setCampaignName(`${prefill.name} (Rerun)`);
    if (prefill.message) setMessage(prefill.message);
    if (prefill.attachmentKey) {
      setAttachmentKey(prefill.attachmentKey);
      setAttachmentLabel(`Previous attachment (${prefill.attachmentKey})`);
    }
    if (Array.isArray(prefill.recipients) && prefill.recipients.length) {
      setRecipients(prefill.recipients);
    }
    onClearPrefill();
  }, [prefill, onClearPrefill]);

  const addRecipient = () => {
    const clean = cNum.replace(/\D/g, '');
    if (!clean) return;
    const phone = `${countryCode}${clean}`;
    if (recipients.some((r) => r.phone === phone)) return;
    setRecipients((prev) => [...prev, { name: cName.trim(), phone }]);
    setCName(''); setCNum('');
  };

  const upload = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    if (f.size > 20 * 1024 * 1024) {
      notify('err', 'File size must be 20 MB or less.');
      return;
    }
    setUploading(true);
    try {
      // Raw binary upload (fast, zero base64 overhead for 20 MB videos & PDFs!)
      const res = await fetch('/api/media', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': f.name,
        },
        body: f,
      });
      const data = (await res.json().catch(() => ({}))) as { key?: string; kind?: string; size?: number; fileName?: string; message?: string; error?: string };
      if (!res.ok || !data.key) {
        notify('err', data.message || data.error || 'Upload failed.');
        return;
      }
      setAttachmentKey(data.key);
      const mb = ((data.size ?? f.size) / (1024 * 1024)).toFixed(2);
      setAttachmentLabel(`${data.fileName || f.name} (${data.kind}, ${mb} MB)`);
      notify('ok', `Attached ${data.fileName || f.name}`);
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="white-card">
      <h2 style={{ marginTop: 0 }}>{t.createMessage}</h2>
      <div className="grid-2">
        <label className="field-lbl">{t.campaignName}<input className="input-el" placeholder={t.campaignNamePh} value={campaignName} onChange={(e) => setCampaignName(e.target.value)} /></label>
        <label className="field-lbl">{t.selectGroupOpt}<select className="input-el" value={groupId} onChange={(e) => setGroupId(e.target.value)}><option value="">{t.optionalGroup}</option>{groups.map((g) => <option key={g.id} value={g.id}>{g.name} ({g.contactCount})</option>)}</select></label>
      </div>

      <div className="row" style={{ marginBottom: '1rem' }}>
        <select className="input-el" value={countryCode} onChange={(e) => setCountryCode(e.target.value)}>
          {COUNTRY_CODES.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <input className="input-el" placeholder={t.name} value={cName} onChange={(e) => setCName(e.target.value)} />
        <input className="input-el" placeholder={t.phonePh} value={cNum} onChange={(e) => setCNum(e.target.value)} />
        <button type="button" className="btn" onClick={addRecipient}>{t.addContact}</button>
      </div>

      {recipients.length > 0 && (
        <div className="table-wrap" style={{ marginBottom: '1rem' }}>
          <table>
            <thead><tr><th>{t.name}</th><th>{t.number}</th><th>{t.remove}</th></tr></thead>
            <tbody>{recipients.map((r, i) => <tr key={r.phone}><td>{r.name || '—'}</td><td>{r.phone}</td><td><button className="btn red sm" onClick={() => setRecipients((prev) => prev.filter((_, idx) => idx !== i))}>×</button></td></tr>)}</tbody>
          </table>
        </div>
      )}

      <label className="field-lbl">{t.message}<textarea className="input-el" rows={4} placeholder={t.messagePh} value={message} onChange={(e) => setMessage(e.target.value)} /></label>

      <div className="row" style={{ justifyContent: 'space-between', marginTop: '0.75rem' }}>
        <div className="row">
          <label className="btn outline" style={{ cursor: uploading ? 'wait' : 'pointer' }}>
            📎 {uploading ? t.uploading : attachmentLabel || t.attachBtn}
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime,application/pdf,.doc,.docx,.xls,.xlsx,.csv,.txt"
              hidden
              disabled={uploading}
              onChange={upload}
            />
          </label>
          {attachmentKey && (
            <button type="button" className="btn red sm" onClick={() => { setAttachmentKey(null); setAttachmentLabel(''); }}>{t.removeFile}</button>
          )}
        </div>
        <button
          className="btn"
          disabled={sending || uploading}
          style={{ padding: '0.75rem 2rem', opacity: sending || uploading ? 0.65 : 1 }}
          onClick={async () => {
            if (sending) return;
            if (!message.trim()) { notify('err', 'Message is required'); return; }
            if (!groupId && !recipients.length) { notify('err', 'Add at least 1 contact or select a Contact Group.'); return; }
            setSending(true);
            try {
              const res = await api<{ campaign: Campaign }>('/campaigns', {
                method: 'POST',
                body: JSON.stringify({ name: campaignName || `Campaign ${new Date().toLocaleString('en-IN')}`, messageTemplate: message, groupId: groupId || null, recipients, attachmentKey }),
              });
              await api(`/campaigns/${res.campaign.id}/start`, { method: 'POST' });
              notify('ok', 'Campaign created & started!');
              onCreated(res.campaign);
            } catch (err) {
              notify('err', (err as Error).message);
            } finally {
              setSending(false);
            }
          }}
        >
          {sending ? t.sending : t.sendCampaign}
        </button>
      </div>
    </div>
  );
}

/* Exact Report.jsx structure */
function ReportView({ t, campaign, onGoStatus }: { t: TDict; campaign: Campaign | null; onGoStatus: () => void }) {
  const [msgs, setMsgs] = useState<{ id: string; phoneE164: string; recipientName: string; status: string }[]>([]);
  useEffect(() => {
    if (!campaign) return;
    api<{ messages: typeof msgs }>(`/campaigns/${campaign.id}/messages`).then((r) => setMsgs(r.messages)).catch(() => {});
  }, [campaign]);
  if (!campaign) return <div className="white-card">{t.noReportSelected}</div>;

  return (
    <>
      <div className="grid-2">
        <div className="white-card">
          <h4 style={{ margin: '0 0 0.5rem' }}>{t.message}</h4>
          <div className="preview-box">{campaign.messageTemplate}</div>
        </div>
        <div className="white-card">
          <h4 style={{ margin: '0 0 0.5rem' }}>{t.attachments}</h4>
          <div className="preview-box">{campaign.attachmentKey ? `${t.attachment}: ${campaign.attachmentKey}` : t.noAttachments}</div>
        </div>
      </div>

      <div className="white-card table-wrap">
        <h4 style={{ margin: '0 0 0.75rem' }}>{t.results} — {campaign.name}</h4>
        <table>
          <thead><tr><th>{t.name}</th><th>{t.number}</th><th>{t.status}</th></tr></thead>
          <tbody>
            {msgs.map((m) => <tr key={m.id}><td>{m.recipientName || '—'}</td><td>{m.phoneE164}</td><td className="t-emerald"><strong>{m.status}</strong></td></tr>)}
            {!msgs.length && <tr><td colSpan={3} style={{ textAlign: 'center', color: '#9ca3af' }}>{t.noRecipients}</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="white-card row" style={{ justifyContent: 'space-between' }}>
        <a className="btn outline" href={`/api/campaigns/${campaign.id}/export.csv`} style={{ textDecoration: 'none' }}><Download size={14} /> {t.downloadCsv}</a>
        <button className="btn" onClick={onGoStatus}>{t.goToStatus}</button>
      </div>
    </>
  );
}

/* Exact Status.jsx centered search header */
function StatusView({ t, campaigns, onRefresh, notify }: { t: TDict; campaigns: Campaign[]; onRefresh: () => void; notify: (k: 'ok' | 'err', m: string) => void }) {
  const [search, setSearch] = useState('');
  const filtered = campaigns.filter((c) => c.name.toLowerCase().includes(search.toLowerCase()));
  return (
    <div className="white-card">
      <div className="list-header">
        <h1>{t.statusReports}</h1>
        <input className="search-input" placeholder={t.searchReportPh} value={search} onChange={(e) => setSearch(e.target.value)} />
        <div style={{ textAlign: 'right', fontSize: '0.88rem', color: '#6b7280' }}>{t.total}: {filtered.length}</div>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>{t.reportName}</th><th>{t.time}</th><th>{t.date}</th><th>{t.status}</th><th>{t.action}</th></tr></thead>
          <tbody>
            {filtered.map((c) => (
              <tr key={c.id}>
                <td>{c.name}</td>
                <td>{new Date(c.createdAt).toLocaleTimeString()}</td>
                <td>{new Date(c.createdAt).toLocaleDateString()}</td>
                <td>{c.status} ({c.totals?.sent ?? 0}/{c.totals?.total ?? 0})</td>
                <td>
                  <div className="row">
                    {c.status === 'running' ? (
                      <button className="btn yellow sm" onClick={async () => { await api(`/campaigns/${c.id}/pause`, { method: 'POST' }); notify('ok', 'Paused'); onRefresh(); }}>{t.pause}</button>
                    ) : c.status !== 'completed' ? (
                      <button className="btn sm" onClick={async () => { await api(`/campaigns/${c.id}/start`, { method: 'POST' }); notify('ok', 'Started'); onRefresh(); }}>{t.start}</button>
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* Exact Rerun.jsx: View (indigo) + Reuse/Rerun Campaign (emerald) + Retry Failed (yellow, only when > 0) + Delete (red)! */
function RerunView({ t, campaigns, onRefresh, onReuse, notify }: {
  t: TDict;
  campaigns: Campaign[];
  onRefresh: () => void;
  onReuse: (data: { name?: string; message?: string; attachmentKey?: string | null; recipients?: { name: string; phone: string }[] }) => void;
  notify: (k: 'ok' | 'err', m: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [active, setActive] = useState<Campaign | null>(null);
  const [activeMsgs, setActiveMsgs] = useState<{ id: string; phoneE164: string; recipientName: string; status: string }[]>([]);
  const filtered = campaigns.filter((c) => c.name.toLowerCase().includes(search.toLowerCase()));

  const openView = async (c: Campaign) => {
    setActive(c);
    const r = await api<{ messages: typeof activeMsgs }>(`/campaigns/${c.id}/messages`);
    setActiveMsgs(r.messages);
  };

  const reuseCampaign = async (c: Campaign) => {
    try {
      const r = await api<{ campaign: Campaign; recipients: { name: string; phone: string }[] }>(`/campaigns/${c.id}`);
      onReuse({
        name: r.campaign.name,
        message: r.campaign.messageTemplate,
        attachmentKey: r.campaign.attachmentKey,
        recipients: r.recipients.map((x) => ({ name: x.name || '', phone: x.phone })),
      });
      notify('ok', `Loaded "${c.name}" into Create Message — ready to edit & send!`);
    } catch (err) {
      notify('err', (err as Error).message);
    }
  };

  return (
    <div className="white-card">
      <div className="list-header">
        <h1>{t.rerun}</h1>
        <input className="search-input" placeholder={t.searchReportPh} value={search} onChange={(e) => setSearch(e.target.value)} />
        <div style={{ textAlign: 'right', fontSize: '0.88rem', color: '#6b7280' }}>{t.total}: {filtered.length}</div>
      </div>

      <div className="table-wrap">
        <table>
          <thead><tr><th>{t.reportName}</th><th>{t.time}</th><th>{t.date}</th><th>{t.summary}</th><th style={{ textAlign: 'center' }}>{t.actions}</th></tr></thead>
          <tbody>
            {filtered.map((c) => (
              <tr key={c.id}>
                <td><strong>{c.name}</strong></td>
                <td>{new Date(c.createdAt).toLocaleTimeString()}</td>
                <td>{new Date(c.createdAt).toLocaleDateString()}</td>
                <td>
                  <span className="t-emerald">{c.totals?.sent ?? 0} {t.sentLbl}</span> ·{' '}
                  <span className="t-red">{c.totals?.failed ?? 0} {t.failedLbl}</span>
                </td>
                <td>
                  <div className="row" style={{ justifyContent: 'center' }}>
                    <button className="btn indigo sm" onClick={() => openView(c)}>{t.view}</button>
                    <button className="btn sm" onClick={() => reuseCampaign(c)}>{t.rerun}</button>
                    {(c.totals?.failed ?? 0) > 0 && (
                      <button className="btn yellow sm" onClick={async () => {
                        const r = await api<{ requeued: number }>(`/campaigns/${c.id}/rerun`, { method: 'POST' });
                        notify('ok', `Requeued ${r.requeued} failed recipients.`); onRefresh();
                      }}>{t.retryFailed} ({c.totals?.failed})</button>
                    )}
                    <button className="btn red sm" onClick={async () => {
                      if (!window.confirm(`Delete campaign "${c.name}"?`)) return;
                      await api(`/campaigns/${c.id}`, { method: 'DELETE' });
                      notify('ok', 'Campaign deleted.'); onRefresh();
                    }}>{t.delete}</button>
                  </div>
                </td>
              </tr>
            ))}
            {!filtered.length && <tr><td colSpan={5} style={{ textAlign: 'center', color: '#6b7280' }}>{t.noCampaigns}</td></tr>}
          </tbody>
        </table>
      </div>

      {active && (
        <div className="modal-bg">
          <div className="modal-box">
            <button className="modal-close" onClick={() => setActive(null)}>✕</button>
            <h3 style={{ marginTop: 0 }}>{t.message}</h3>
            <div className="preview-box" style={{ marginBottom: '1rem' }}>{active.messageTemplate}</div>
            {active.attachmentKey && (
              <div style={{ marginBottom: '1rem' }}>
                <strong>{t.attachment}:</strong>{' '}
                <a href={`/api/media/${active.attachmentKey}`} target="_blank" rel="noreferrer">{active.attachmentKey}</a>
              </div>
            )}
            <h3>{t.results}</h3>
            <div className="table-wrap">
              <table>
                <thead><tr><th>{t.name}</th><th>{t.number}</th><th>{t.status}</th></tr></thead>
                <tbody>{activeMsgs.map((m) => <tr key={m.id}><td>{m.recipientName || '—'}</td><td>{m.phoneE164}</td><td className="t-emerald">{m.status}</td></tr>)}</tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* Contact Groups: Create Group (listed below) + Direct Name/Phone save + PDF/Excel/CSV auto-import into selected group */
function GroupsView({ t, notify }: { t: TDict; notify: (k: 'ok' | 'err', m: string) => void }) {
  const [groups, setGroups] = useState<Group[]>([]);
  const [selected, setSelected] = useState('');
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [newGroupName, setNewGroupName] = useState('');
  const [countryCode, setCountryCode] = useState('+91');
  const [cName, setCName] = useState('');
  const [cPhone, setCPhone] = useState('');
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [viewingGroup, setViewingGroup] = useState<Group | null>(null);
  const [editingGroup, setEditingGroup] = useState<Group | null>(null);
  const [editGroupName, setEditGroupName] = useState('');

  const loadGroups = useCallback(async (selectId?: string) => {
    const r = await api<{ groups: Group[] }>('/groups');
    setGroups(r.groups);
    if (selectId) setSelected(selectId);
    else if (r.groups.length && !r.groups.some((g) => g.id === selected)) {
      setSelected(r.groups[0].id);
    }
  }, [selected]);

  const loadContacts = useCallback(async (gid: string) => {
    if (!gid) { setContacts([]); return; }
    try {
      const r = await api<{ contacts: Contact[] }>(`/groups/${gid}/contacts`);
      setContacts(r.contacts);
    } catch (err) {
      notify('err', (err as Error).message);
    }
  }, [notify]);

  useEffect(() => { void loadGroups().catch(() => {}); }, [loadGroups]);
  useEffect(() => { if (selected) void loadContacts(selected); }, [selected, loadContacts]);

  const readAsDataUrl = (file: File) =>
    new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(new Error('Failed to read file'));
      r.readAsDataURL(file);
    });

  const handleFileIntoExisting = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    if (!selected) {
      notify('err', 'Pehle koi group select ya create karein!');
      return;
    }
    setImporting(true);
    try {
      const dataUrl = await readAsDataUrl(f);
      const r = await api<{ imported: number; duplicates: number; invalid: number }>(`/groups/${selected}/import-file`, {
        method: 'POST',
        body: JSON.stringify({ fileName: f.name, dataUrl }),
      });
      notify('ok', `Saved ${r.imported} contacts (duplicates: ${r.duplicates}, invalid: ${r.invalid}).`);
      await loadGroups(selected);
      await loadContacts(selected);
    } catch (err) {
      notify('err', (err as Error).message || 'File import failed');
    } finally {
      setImporting(false);
    }
  };

  return (
    <>
      {/* Centered Create Group bar */}
      <div className="white-card">
        <form className="row" style={{ justifyContent: 'center' }} onSubmit={async (e) => {
          e.preventDefault();
          if (!newGroupName.trim()) return;
          try {
            const r = await api<{ group: Group }>('/groups', { method: 'POST', body: JSON.stringify({ name: newGroupName.trim() }) });
            setNewGroupName('');
            notify('ok', `Group "${r.group.name}" created.`);
            await loadGroups(r.group.id);
            await loadContacts(r.group.id);
          } catch (err) {
            notify('err', (err as Error).message);
          }
        }}>
          <input className="input-el" required placeholder={t.newGroupPh} value={newGroupName} onChange={(e) => setNewGroupName(e.target.value)} style={{ minWidth: 260 }} />
          <button className="btn">{t.createGroup}</button>
        </form>
      </div>

      {/* Selected group: direct Name+Phone save + Import PDF/Excel/CSV */}
      <div className="white-card">
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: '0.9rem' }}>
          <div className="row">
            <strong>{t.selectedGroup}</strong>
            <select className="input-el" value={selected} onChange={(e) => setSelected(e.target.value)}>
              <option value="">{t.selectGroupPh}</option>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name} ({g.contactCount})</option>)}
            </select>
          </div>

          <label className="btn outline" style={{ cursor: importing ? 'wait' : 'pointer' }}>
            📥 {importing ? t.importing : t.importFileBtn}
            <input type="file" accept=".pdf,.xlsx,.xls,.csv,.txt,application/pdf" hidden disabled={importing} onChange={handleFileIntoExisting} />
          </label>
        </div>

        <form className="row" onSubmit={async (e) => {
          e.preventDefault();
          if (!selected) { notify('err', 'Pehle koi group select ya create karein!'); return; }
          const raw = cPhone.trim();
          const digits = raw.replace(/\D/g, '');
          if (digits.length < 10) { notify('err', 'Valid 10-digit phone number daalein.'); return; }
          const ccDigits = countryCode.replace(/\D/g, '');
          const fullPhone = raw.startsWith('+')
            ? `+${digits}`
            : digits.length > 10 && digits.startsWith(ccDigits)
              ? `+${digits}`
              : `${countryCode}${digits}`;
          setSaving(true);
          try {
            await api(`/groups/${selected}/contacts`, {
              method: 'POST',
              body: JSON.stringify({ name: cName.trim(), phone: fullPhone }),
            });
            setCName(''); setCPhone('');
            notify('ok', `Saved ${fullPhone} to group!`);
            await loadGroups(selected);
            await loadContacts(selected);
          } catch (err) {
            const msg = (err as Error).message;
            notify('err', msg === 'duplicate_contact' ? 'Ye phone number is group mein pehle se saved hai.' : msg);
          } finally {
            setSaving(false);
          }
        }}>
          <select className="input-el" value={countryCode} onChange={(e) => setCountryCode(e.target.value)}>
            {COUNTRY_CODES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <input className="input-el" placeholder={t.contactNamePh} value={cName} onChange={(e) => setCName(e.target.value)} />
          <input className="input-el" required placeholder={t.phonePh} value={cPhone} onChange={(e) => setCPhone(e.target.value)} />
          <button className="btn" disabled={!selected || saving}>{saving ? t.saving : t.saveContact}</button>
        </form>
      </div>

      {/* Groups summary table: Group Name | Total Contact | View | Edit | Delete */}
      <div className="white-card table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t.groupName}</th>
              <th>{t.totalContact}</th>
              <th style={{ textAlign: 'center' }}>{t.view}</th>
              <th style={{ textAlign: 'center' }}>{t.edit}</th>
              <th style={{ textAlign: 'center' }}>{t.delete}</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <tr key={g.id}>
                <td><strong>{g.name}</strong></td>
                <td>{g.contactCount}</td>
                <td style={{ textAlign: 'center' }}>
                  <button className="btn sm" onClick={async () => {
                    setSelected(g.id);
                    setViewingGroup(g);
                    await loadContacts(g.id);
                  }}>{t.view}</button>
                </td>
                <td style={{ textAlign: 'center' }}>
                  <button className="btn indigo sm" onClick={async () => {
                    setSelected(g.id);
                    setEditingGroup(g);
                    setEditGroupName(g.name);
                    await loadContacts(g.id);
                  }}>{t.edit}</button>
                </td>
                <td style={{ textAlign: 'center' }}>
                  <button className="btn red sm" onClick={async () => {
                    if (!window.confirm(`Delete group "${g.name}" and its contacts?`)) return;
                    try {
                      await api(`/groups/${g.id}`, { method: 'DELETE' });
                      if (selected === g.id) { setSelected(''); setContacts([]); }
                      notify('ok', 'Group deleted.');
                      await loadGroups();
                    } catch (err) { notify('err', (err as Error).message); }
                  }}>{t.delete}</button>
                </td>
              </tr>
            ))}
            {!groups.length && <tr><td colSpan={5} style={{ textAlign: 'center', color: '#6b7280' }}>{t.noGroups}</td></tr>}
          </tbody>
        </table>
      </div>

      {/* View Group Modal (read-only contacts list) */}
      {viewingGroup && (
        <div className="modal-bg">
          <div className="modal-box">
            <button className="modal-close" onClick={() => setViewingGroup(null)}>✕</button>
            <h3 style={{ marginTop: 0 }}>{viewingGroup.name} — {t.contacts} ({contacts.length})</h3>
            <div className="table-wrap">
              <table>
                <thead><tr><th>#</th><th>{t.phone}</th><th>{t.name}</th><th>{t.consent}</th></tr></thead>
                <tbody>
                  {contacts.map((c, i) => (
                    <tr key={c.id}>
                      <td>{i + 1}</td>
                      <td><strong>{c.phoneE164}</strong></td>
                      <td>{c.name || '—'}</td>
                      <td>{c.isOptedOut ? t.optedOut : t.eligible}</td>
                    </tr>
                  ))}
                  {!contacts.length && <tr><td colSpan={4} style={{ textAlign: 'center', color: '#6b7280' }}>{t.noContacts}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Edit Group Modal: rename + view/remove all saved contacts */}
      {editingGroup && (
        <div className="modal-bg">
          <div className="modal-box">
            <button className="modal-close" onClick={() => setEditingGroup(null)}>✕</button>
            <h3 style={{ marginTop: 0 }}>{t.editGroup}</h3>
            <form className="row" style={{ marginBottom: '1rem' }} onSubmit={async (e) => {
              e.preventDefault();
              if (!editGroupName.trim()) return;
              try {
                await api(`/groups/${editingGroup.id}`, { method: 'PATCH', body: JSON.stringify({ name: editGroupName.trim() }) });
                setEditingGroup({ ...editingGroup, name: editGroupName.trim() });
                notify('ok', 'Group name updated.');
                await loadGroups(editingGroup.id);
              } catch (err) { notify('err', (err as Error).message); }
            }}>
              <input className="input-el" required value={editGroupName} onChange={(e) => setEditGroupName(e.target.value)} style={{ flex: 1 }} />
              <button className="btn sm">{t.renameGroup}</button>
            </form>

            <h4 style={{ margin: '0.5rem 0' }}>{t.savedContacts} ({contacts.length})</h4>
            <div className="table-wrap">
              <table>
                <thead><tr><th>{t.phone}</th><th>{t.name}</th><th>{t.consent}</th><th>{t.delete}</th></tr></thead>
                <tbody>
                  {contacts.map((c) => (
                    <tr key={c.id}>
                      <td><strong>{c.phoneE164}</strong></td>
                      <td>{c.name || '—'}</td>
                      <td>{c.isOptedOut ? t.optedOut : t.eligible}</td>
                      <td>
                        <button className="btn red sm" onClick={async () => {
                          await api(`/groups/${editingGroup.id}/contacts/${c.id}`, { method: 'DELETE' });
                          await loadGroups(editingGroup.id);
                          await loadContacts(editingGroup.id);
                        }}>{t.remove}</button>
                      </td>
                    </tr>
                  ))}
                  {!contacts.length && <tr><td colSpan={4} style={{ textAlign: 'center', color: '#6b7280' }}>{t.noContacts}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function SuppressionView({ t, isOwner, notify }: { t: TDict; isOwner: boolean; notify: (k: 'ok' | 'err', m: string) => void }) {
  const [list, setList] = useState<{ phoneE164: string; reason: string; createdAt: string }[]>([]);
  const [phone, setPhone] = useState('');
  const load = useCallback(async () => { const r = await api<{ list: typeof list }>('/suppression'); setList(r.list); }, []);
  useEffect(() => { load().catch(() => {}); }, [load]);
  return (
    <div className="white-card">
      <h2 style={{ marginTop: 0 }}>{t.optOut}</h2>
      <form className="row" style={{ marginBottom: '1rem' }} onSubmit={async (e) => { e.preventDefault(); await api('/suppression', { method: 'POST', body: JSON.stringify({ phone }) }); setPhone(''); notify('ok', 'Added.'); load(); }}>
        <input className="input-el" required placeholder={t.phonePh} value={phone} onChange={(e) => setPhone(e.target.value)} />
        <button className="btn red">{t.addOptOut}</button>
      </form>
      <div className="table-wrap"><table><thead><tr><th>{t.phone}</th><th>{t.reasonPh}</th>{isOwner && <th>{t.action}</th>}</tr></thead><tbody>{list.map((s) => <tr key={s.phoneE164}><td>{s.phoneE164}</td><td>{s.reason}</td>{isOwner && <td><button className="btn outline sm" onClick={async () => { await api(`/suppression/${encodeURIComponent(s.phoneE164)}`, { method: 'DELETE' }); load(); }}>{t.remove}</button></td>}</tr>)}</tbody></table></div>
    </div>
  );
}

function WhatsAppQRView({ t, liveState, onState, notify }: {
  t: TDict;
  liveState: { adapterMode: string; status: string; qrCode: string | null; phoneLabel: string | null } | null;
  onState: (s: { adapterMode: string; status: string; qrCode: string | null; phoneLabel: string | null }) => void;
  notify: (k: 'ok' | 'err', m: string) => void;
}) {
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await api<{ session: { adapterMode: string; status: string; qrCode: string | null; phoneLabel: string | null } }>('/wa-session');
    onState(r.session);
  }, [onState]);

  useEffect(() => {
    void load().catch(() => {});
    const t = window.setInterval(() => {
      void load().catch(() => {});
    }, 2000);
    return () => window.clearInterval(t);
  }, [load]);

  const connect = async () => {
    setBusy(true);
    try {
      const r = await api<{ session: { adapterMode: string; status: string; qrCode: string | null; phoneLabel: string | null } }>('/wa-session/connect', { method: 'POST' });
      onState(r.session);
      notify('ok', 'Generating WhatsApp QR… please scan with Linked Devices.');
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      await api('/wa-session/disconnect', { method: 'POST' });
      onState({ adapterMode: liveState?.adapterMode ?? 'baileys', status: 'disconnected', qrCode: null, phoneLabel: null });
      notify('ok', 'WhatsApp disconnected.');
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const status = liveState?.status ?? 'disconnected';

  if (status === 'connected') {
    return (
      <div className="white-card" style={{ maxWidth: 460, margin: '2rem auto', textAlign: 'center' }}>
        <h2 className="t-emerald" style={{ marginTop: 0 }}>✅ {t.waConnected}</h2>
        <p style={{ fontSize: '1.05rem', fontWeight: 600 }}>{liveState?.phoneLabel || t.waConnected}</p>
        <p style={{ color: '#6b7280', fontSize: '0.85rem' }}>{t.waConnectedHelp}</p>
        <button className="btn red" disabled={busy} onClick={disconnect}>{t.disconnectWa}</button>
      </div>
    );
  }

  return (
    <div className="white-card" style={{ maxWidth: 460, margin: '2rem auto', textAlign: 'center' }}>
      <QrCode size={42} color="#059669" />
      <h2 style={{ margin: '0.5rem 0' }}>{t.qrTitle}</h2>
      <p style={{ color: '#6b7280', fontSize: '0.85rem', margin: '0 0 1rem' }}>{t.qrHelp}</p>

      {liveState?.qrCode ? (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.75rem', marginBottom: '1rem' }}>
          <img
            src={liveState.qrCode}
            alt="WhatsApp Link QR Code"
            style={{ width: 260, height: 260, border: '2px solid #059669', borderRadius: 12, padding: 6, background: '#fff' }}
          />
          <span style={{ fontSize: '0.8rem', color: '#059669', fontWeight: 600 }}>{t.qrTitle}</span>
        </div>
      ) : (
        <p style={{ color: '#6b7280', marginBottom: '1rem' }}>
          {busy ? t.waitingQr : t.clickGenQr}
        </p>
      )}

      <div className="row" style={{ justifyContent: 'center' }}>
        <button className="btn" disabled={busy} onClick={connect}>
          {liveState?.qrCode ? t.refreshQr : t.generateQr}
        </button>
        {liveState?.qrCode && (
          <button className="btn red" disabled={busy} onClick={disconnect}>{t.cancel}</button>
        )}
      </div>
      <p style={{ marginTop: '1rem', fontSize: '0.75rem', color: '#9ca3af' }}>
        {t.adapter}: <strong>{liveState?.adapterMode ?? 'baileys'}</strong> · {t.status}: <strong>{status}</strong>
      </p>
    </div>
  );
}

/* Exact admin-panel/src/pages/Dashboard.jsx (Insights bar + Create User 3-col card + Users Table!) */
function AdminDashboardView({ t, currentUserId, notify }: { t: TDict; currentUserId: string; notify: (k: 'ok' | 'err', m: string) => void }) {
  const [ops, setOps] = useState<User[]>([]);
  const [kpis, setKpis] = useState<Record<string, number> | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showCreatePwd, setShowCreatePwd] = useState(false);
  const [resetTarget, setResetTarget] = useState<User | null>(null);
  const [newPwd, setNewPwd] = useState('');
  const [showResetPwd, setShowResetPwd] = useState(true);
  const [resetting, setResetting] = useState(false);

  const load = useCallback(async () => {
    const [o, a] = await Promise.all([api<{ operators: User[] }>('/admin/operators'), api<{ kpis: Record<string, number> }>('/admin/analytics')]);
    setOps(o.operators); setKpis(a.kpis);
  }, []);
  useEffect(() => { load().catch(() => {}); }, [load]);

  return (
    <>
      {kpis && (
        <div className="white-card insights-bar">
          <span>🟢 {t.onlineUsers}: <strong>{kpis.onlineUsers}</strong></span>
          <span>👥 {t.totalUsers}: <strong>{kpis.totalUsers}</strong></span>
          <span>🟢 {t.allSystemsOk}</span>
        </div>
      )}

      <div className="white-card">
        <h3 style={{ marginTop: 0 }}>👤 {t.createUser}</h3>
        <div className="grid-3">
          <input className="input-el" name="new-user-name" autoComplete="off" placeholder={t.name} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          <input className="input-el" name="new-user-email" autoComplete="new-email" type="email" placeholder={t.email} value={email} onChange={(e) => setEmail(e.target.value)} />
          <div style={{ display: 'flex', gap: '0.4rem' }}>
            <input
              className="input-el"
              name="new-user-password"
              autoComplete="new-password"
              style={{ flex: 1, minWidth: 0 }}
              type={showCreatePwd ? 'text' : 'password'}
              placeholder={t.password}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button type="button" className="btn outline sm" onClick={() => setShowCreatePwd((v) => !v)}>
              {showCreatePwd ? t.hidePwd : t.showPwd}
            </button>
          </div>
        </div>
        <button className="btn" onClick={async () => {
          try { await api('/admin/operators', { method: 'POST', body: JSON.stringify({ displayName, email, password, role: 'operator' }) }); setDisplayName(''); setEmail(''); setPassword(''); notify('ok', 'User created.'); load(); }
          catch (err) { notify('err', (err as Error).message); }
        }}>{t.create}</button>
      </div>

      <div className="white-card table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t.name}</th>
              <th>{t.email}</th>
              <th>{t.role}</th>
              <th>{t.account}</th>
              <th>{t.onlineLastSeen}</th>
              <th style={{ textAlign: 'center' }}>{t.actions}</th>
            </tr>
          </thead>
          <tbody>
            {ops.map((o) => {
              const isSelf = o.id === currentUserId;
              const enabled = o.isEnabled !== false;
              return (
                <tr key={o.id}>
                  <td><strong>{o.displayName}</strong> {isSelf && <span style={{ fontSize: '0.72rem', color: '#059669' }}>({t.you})</span>}</td>
                  <td>{o.email}</td>
                  <td>{o.role}</td>
                  <td>
                    <span className={`badge ${enabled ? 'online' : 'failed'}`}>
                      {enabled ? t.active : t.disabled}
                    </span>
                  </td>
                  <td className={o.online ? 't-emerald' : ''}>{o.online ? `🟢 ${t.online}` : t.offline}</td>
                  <td>
                    <div className="row" style={{ justifyContent: 'center' }}>
                      <button className="btn yellow sm" onClick={() => { setResetTarget(o); setNewPwd(''); setShowResetPwd(true); }}>
                        {t.resetPassword}
                      </button>
                      {!isSelf && (
                        <>
                          <button
                            className={`btn sm ${enabled ? 'outline' : ''}`}
                            onClick={async () => {
                              try {
                                const r = await api<{ isEnabled: boolean }>(`/admin/operators/${o.id}/toggle`, { method: 'PATCH' });
                                notify('ok', r.isEnabled ? `${o.email} enabled.` : `${o.email} disabled & logged out.`);
                                load();
                              } catch (err) { notify('err', (err as Error).message); }
                            }}
                          >
                            {enabled ? t.disable : t.enable}
                          </button>
                          <button
                            className="btn red sm"
                            onClick={async () => {
                              if (!window.confirm(`Delete user "${o.displayName}" (${o.email})?`)) return;
                              try {
                                await api(`/admin/operators/${o.id}`, { method: 'DELETE' });
                                notify('ok', `${o.email} deleted.`);
                                load();
                              } catch (err) { notify('err', (err as Error).message); }
                            }}
                          >
                            {t.delete}
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {resetTarget && (
        <div className="modal-bg">
          <div className="modal-box" style={{ maxWidth: 460 }}>
            <button className="modal-close" onClick={() => setResetTarget(null)}>✕</button>
            <h3 style={{ marginTop: 0 }}>{t.resetPassword}</h3>
            <p style={{ color: '#6b7280', fontSize: '0.88rem', marginTop: 0 }}>
              <strong>{resetTarget.displayName}</strong> ({resetTarget.email})
            </p>
            <form onSubmit={async (e) => {
              e.preventDefault();
              if (newPwd.length < 8) { notify('err', 'Password kam se kam 8 characters ka hona chahiye.'); return; }
              setResetting(true);
              try {
                await api(`/admin/operators/${resetTarget.id}/reset-password`, {
                  method: 'PATCH',
                  body: JSON.stringify({ newPassword: newPwd }),
                });
                notify('ok', `Password updated for ${resetTarget.email}`);
                setResetTarget(null); setNewPwd('');
              } catch (err) {
                notify('err', (err as Error).message);
              } finally {
                setResetting(false);
              }
            }}>
              <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem' }}>
                <input
                  className="input-el"
                  style={{ flex: 1 }}
                  required
                  minLength={8}
                  type={showResetPwd ? 'text' : 'password'}
                  placeholder={t.newPasswordPh}
                  value={newPwd}
                  onChange={(e) => setNewPwd(e.target.value)}
                />
                <button type="button" className="btn outline sm" onClick={() => setShowResetPwd((v) => !v)}>
                  {showResetPwd ? t.hidePwd : t.showPwd}
                </button>
              </div>
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="btn outline sm" onClick={() => setResetTarget(null)}>{t.cancel}</button>
                <button className="btn" disabled={resetting}>{resetting ? '…' : t.updatePassword}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}

function AdminLogsView({ t }: { t: TDict }) {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  useEffect(() => { api<{ events: AuditEvent[] }>('/admin/audit').then((r) => setEvents(r.events)).catch(() => {}); }, []);
  return (
    <div className="white-card table-wrap">
      <h2 style={{ marginTop: 0 }}>{t.adminLogs}</h2>
      <table><thead><tr><th>{t.time}</th><th>{t.actor}</th><th>{t.action}</th><th>{t.entity}</th><th>{t.status}</th></tr></thead><tbody>
        {events.map((ev) => <tr key={ev.id}><td>{new Date(ev.createdAt).toLocaleString('en-IN')}</td><td>{ev.actorName || 'system'}</td><td>{ev.action}</td><td>{ev.entityType}</td><td>{ev.status}</td></tr>)}
      </tbody></table>
    </div>
  );
}
