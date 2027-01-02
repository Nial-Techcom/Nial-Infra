import type {
  AdminSettings, AdminUser, Alert, AuthConfig, Client, Device, Invitation, InvitePreview, LicenseStatus, LicenseSummary, Link, LibraryItem, Member, MemberRole, Rack, Revision, Role, Site, UpdateInfo, User, Vendor,
} from './types';
import type { ShmnltFile } from './shmnlt';

export class ApiError extends Error {
  constructor(public status: number, message: string, public details?: unknown) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ApiOptions {
  /** e.g. "http://localhost:5000/api/v1" or "/api/v1" */
  baseUrl: string;
  getToken: () => string | null | undefined;
  onUnauthorized?: () => void;
  /** Called when a feature needs a licence (402) or the service is in maintenance (503): time to read the licence state again. */
  onLicenseRequired?: () => void;
  fetchImpl?: typeof fetch;
}

export type DeviceInput = Partial<Omit<Device, 'id' | 'createdAt' | 'updatedAt' | 'hasCredentials' | 'credentialsUsername'>> & {
  clientId?: string;
  name?: string;
  type?: Device['type'];
  mgmtUsername?: string | null;
  mgmtPassword?: string | null;
};
export type LinkInput = Partial<Omit<Link, 'id' | 'clientId' | 'createdAt' | 'updatedAt'>>;

/**
 * Tiny fetch-based client used by the web, desktop and mobile apps,
 * so all three speak to the server exactly the same way.
 */
export function createApi(opts: ApiOptions) {
  const doFetch = (...a: Parameters<typeof fetch>) => (opts.fetchImpl ?? fetch)(...a);
  const base = () => opts.baseUrl.replace(/\/+$/, '');

  async function raw(method: string, path: string, body?: unknown, query?: Record<string, string | undefined>): Promise<Response> {
    const qs = query
      ? '?' + Object.entries(query).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v as string)}`).join('&')
      : '';
    const headers: Record<string, string> = {};
    const token = opts.getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await doFetch(`${base()}${path}${qs === '?' ? '' : qs}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) {
      throw new ApiError(0, 'Network error', e);
    }
    if (!res.ok) {
      let message = res.statusText || 'Request failed';
      let details: unknown;
      let code: unknown;
      try {
        const j = await res.json();
        message = j.error ?? message;
        details = j.details;
        code = j.code;
      } catch {
        /* non JSON body */
      }
      if (res.status === 401 && token) opts.onUnauthorized?.();
      if (res.status === 402 || code === 'MAINTENANCE') opts.onLicenseRequired?.();
      throw new ApiError(res.status, message, details);
    }
    return res;
  }
  const json = async <T>(method: string, path: string, body?: unknown, query?: Record<string, string | undefined>) =>
    (await (await raw(method, path, body, query)).json()) as T;

  return {
    health: () => json<{ status: string }>('GET', '/health'),
    auth: {
      login: (email: string, password: string) => json<{ token: string; user: User }>('POST', '/auth/login', { email, password }),
      me: () => json<{ user: User }>('GET', '/auth/me'),
      changePassword: (currentPassword: string, newPassword: string) => json<{ success: true; token: string }>('POST', '/auth/change-password', { currentPassword, newPassword }),
      config: () => json<AuthConfig>('GET', '/auth/config'),
      register: (u: { email: string; name: string; password: string; inviteToken?: string }) => json<{ token: string; user: User }>('POST', '/auth/register', u),
      forgotPassword: (email: string) => json<{ success: true }>('POST', '/auth/forgot-password', { email }),
      resetPassword: (token: string, newPassword: string) => json<{ success: true }>('POST', '/auth/reset-password', { token, newPassword }),
    },
    invitations: {
      preview: (token: string) => json<InvitePreview>('GET', '/invitations/preview', undefined, { token }),
      accept: (token: string) => json<{ clientId: string }>('POST', '/invitations/accept', { token }),
    },
    license: {
      status: () => json<LicenseSummary>('GET', '/license/status'),
      get: () => json<{ license: LicenseStatus }>('GET', '/license'),
      import: (license: string) => json<{ license: LicenseStatus }>('POST', '/license', { license }),
      check: () => json<{ license: LicenseStatus }>('POST', '/license/check'),
      report: (body: { title: string; message: string; email: string }) => json<{ ok: true }>('POST', '/license/report', body),
      update: () => json<{ update: UpdateInfo }>('GET', '/license/update'),
      checkUpdate: () => json<{ update: UpdateInfo }>('POST', '/license/update/check'),
      request: (body: { customer: string; email: string; note: string }) => json<{ license: LicenseStatus }>('POST', '/license/request', body),
    },
    admin: {
      settings: () => json<AdminSettings>('GET', '/admin/settings'),
      updateSettings: (s: {
        publicUrl?: string; allowRegistration?: boolean; currentPassword?: string;
        smtp?: { host: string; port: number; secure: boolean; user: string; password?: string; from: string };
      }) => json<AdminSettings>('PUT', '/admin/settings', s),
      testSmtp: (to: string) => json<{ success: true }>('POST', '/admin/settings/smtp-test', { to }),
    },
    members: {
      list: (clientId: string) => json<{ members: Member[]; invitations: Invitation[] }>('GET', `/clients/${clientId}/members`),
      invite: (clientId: string, email: string, role: MemberRole) =>
        json<{ invitation: Invitation; emailSent: boolean; link: string }>('POST', `/clients/${clientId}/invitations`, { email, role }),
      revokeInvitation: (id: string) => json<{ success: true }>('DELETE', `/invitations/${id}`),
      setRole: (clientId: string, userId: string, role: MemberRole) => json<{ success: true }>('PATCH', `/clients/${clientId}/members/${userId}`, { role }),
      remove: (clientId: string, userId: string) => json<{ success: true }>('DELETE', `/clients/${clientId}/members/${userId}`),
    },
    library: {
      list: () => json<{ items: LibraryItem[] }>('GET', '/library'),
      create: (i: Omit<LibraryItem, 'id'>) => json<{ item: LibraryItem }>('POST', '/library', i),
      update: (id: string, i: Omit<LibraryItem, 'id'>) => json<{ item: LibraryItem }>('PUT', `/library/${id}`, i),
      remove: (id: string) => json<{ success: true }>('DELETE', `/library/${id}`),
    },
    users: {
      list: () => json<{ users: AdminUser[] }>('GET', '/users'),
      create: (u: { email: string; name: string; password: string }) => json<{ user: AdminUser }>('POST', '/users', u),
      update: (id: string, u: { name: string }) => json<{ user: AdminUser }>('PATCH', `/users/${id}`, u),
      remove: (id: string) => json<{ success: true }>('DELETE', `/users/${id}`),
      lock: (id: string) => json<{ user: AdminUser }>('POST', `/users/${id}/lock`),
      unlock: (id: string) => json<{ user: AdminUser }>('POST', `/users/${id}/unlock`),
      sendReset: (id: string) => json<{ success: true }>('POST', `/users/${id}/send-reset`),
    },
    clients: {
      list: () => json<{ clients: Client[] }>('GET', '/clients'),
      create: (name: string) => json<{ client: Client }>('POST', '/clients', { name }),
      rename: (id: string, name: string) => json<{ client: Client }>('PATCH', `/clients/${id}`, { name }),
      remove: (id: string) => json<{ success: true }>('DELETE', `/clients/${id}`),
      topology: (id: string) => json<{ client: Client; sites: Site[]; racks: Rack[]; devices: Device[]; links: Link[] }>('GET', `/clients/${id}/topology`),
      exportShmnlt: (id: string) => json<ShmnltFile>('GET', `/clients/${id}/export`),
      importShmnlt: (id: string, file: ShmnltFile) => json<{ devices: number; links: number }>('POST', `/clients/${id}/import`, file),
    },
    sites: {
      list: (clientId?: string) => json<{ sites: Site[] }>('GET', '/sites', undefined, { clientId }),
      create: (clientId: string, name: string) => json<{ site: Site }>('POST', '/sites', { clientId, name }),
      rename: (id: string, name: string) => json<{ site: Site }>('PATCH', `/sites/${id}`, { name }),
      remove: (id: string) => json<{ success: true }>('DELETE', `/sites/${id}`),
    },
    racks: {
      create: (r: { clientId: string; name: string; units?: number; siteId?: string | null }) => json<{ rack: Rack }>('POST', '/racks', r),
      update: (id: string, r: { name?: string; units?: number; siteId?: string | null }) => json<{ rack: Rack }>('PUT', `/racks/${id}`, r),
      remove: (id: string) => json<{ success: true }>('DELETE', `/racks/${id}`),
    },
    devices: {
      list: (clientId?: string) => json<{ devices: Device[] }>('GET', '/devices', undefined, { clientId }),
      create: (d: DeviceInput & { clientId: string; name: string; type: Device['type'] }) => json<{ device: Device }>('POST', '/devices', d),
      update: (id: string, d: DeviceInput) => json<{ device: Device }>('PUT', `/devices/${id}`, d),
      remove: (id: string) => json<{ success: true }>('DELETE', `/devices/${id}`),
      credentials: (id: string) => json<{ username: string | null; password: string | null }>('GET', `/devices/${id}/credentials`),
    },
    links: {
      list: (q: { clientId?: string; deviceId?: string }) => json<{ links: Link[] }>('GET', '/links', undefined, q),
      create: (l: LinkInput & { sourceId: string; sourcePort: string; destId: string; destPort: string; mode: Link['mode'] }) => json<{ link: Link }>('POST', '/links', l),
      update: (id: string, l: LinkInput) => json<{ link: Link }>('PUT', `/links/${id}`, l),
      remove: (id: string) => json<{ success: true }>('DELETE', `/links/${id}`),
    },
    validate: (clientId: string) => json<{ alerts: Alert[] }>('POST', '/validate', { clientId }),
    exports: {
      csv: async (clientId: string) => (await raw('GET', '/export/csv', undefined, { clientId })).text(),
      config: async (q: { clientId?: string; deviceId?: string; vendor: Vendor }) => (await raw('GET', '/export/config', undefined, q)).text(),
      pdf: async (clientId: string) => (await raw('GET', '/export/pdf', undefined, { clientId })).arrayBuffer(),
    },
    revisions: {
      list: (clientId: string) => json<{ revisions: Revision[] }>('GET', `/clients/${clientId}/revisions`),
      create: (clientId: string, note?: string) => json<{ revision: Revision }>('POST', `/clients/${clientId}/revisions`, { note }),
      restore: (id: string) => json<{ success: true }>('POST', `/revisions/${id}/restore`),
    },
  };
}

export type NialInfraApi = ReturnType<typeof createApi>;
