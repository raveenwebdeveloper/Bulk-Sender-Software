export interface User {
  id: string;
  email: string;
  displayName: string;
  role: 'owner' | 'operator';
  dailyLimit: number;
  online?: boolean;
  isEnabled?: boolean;
  lastSeenAt?: string | null;
}

export interface Group { id: string; name: string; description: string; contactCount: number; }
export interface Contact { id: string; phoneE164: string; name: string; isOptedOut: boolean; }

export interface CampaignTotals {
  total: number; queued: number; sending: number; sent: number; failed: number; skipped: number;
}

export interface Campaign {
  id: string;
  name: string;
  messageTemplate: string;
  attachmentKey: string | null;
  status: 'draft' | 'running' | 'paused' | 'stopped' | 'completed';
  maxPerMinute: number;
  maxRetries: number;
  createdAt: string;
  totals: CampaignTotals;
}

export interface AuditEvent {
  id: string; action: string; entityType: string; entityId: string | null; status: string; severity: string; createdAt: string; actorName: string | null;
}
