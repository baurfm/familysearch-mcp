import { logRequest } from './request-log.js';

const BASE_URL = 'https://www.familysearch.org';
const REQUEST_TIMEOUT_MS = 30_000;

// FamilySearch tree person IDs look like "KWQS-BBQ" or "PJF4-81Q" (4 + 3-4 alphanumerics).
export const PERSON_ID_PATTERN = /^[A-Z0-9]{4}-[A-Z0-9]{3,4}$/;

function personPath(personId: string): string {
  const id = personId.trim().toUpperCase();
  if (!PERSON_ID_PATTERN.test(id)) {
    throw new FamilySearchSessionError(`Invalid FamilySearch person ID: "${personId}" (expected e.g. KWQS-BBQ)`, 400);
  }
  return encodeURIComponent(id);
}

// Birth year from a card lifespan such as "1774–1826", "1774–Deceased", "–1755" or "Living".
function birthYear(lifespan?: string): string | undefined {
  return lifespan?.split(/[–-]/)[0]?.match(/\d{4}/)?.[0];
}

export class FamilySearchSessionError extends Error {
  constructor(message: string, public statusCode?: number) {
    super(message);
    this.name = 'FamilySearchSessionError';
  }
}

interface CardEventDetails {
  date?: { originalText?: string; localizedText?: string };
  place?: { originalText?: string; localizedText?: string };
}

interface CardEvent {
  details?: CardEventDetails;
}

export interface PersonCard {
  id?: string;
  name?: string;
  gender?: string;
  lifespan?: string;
  birth?: CardEvent;
  death?: CardEvent;
  living?: boolean;
  mePersonCisId?: string;
  genderConclusion?: { details?: { gender?: string } };
}

export function formatCardEvent(event?: CardEvent): { date?: string; place?: string } {
  return {
    date: event?.details?.date?.localizedText || event?.details?.date?.originalText,
    place: event?.details?.place?.localizedText || event?.details?.place?.originalText,
  };
}

export function formatCardBirthDeath(card: PersonCard): { birth: string; death: string } {
  const birthDetails = formatCardEvent(card.birth);
  const birth =
    birthDetails.date || birthDetails.place
      ? `${birthDetails.date || 'Unknown date'} - ${birthDetails.place || 'Unknown place'}`
      : 'Unknown';

  if (card.living) {
    return { birth, death: 'Living' };
  }

  const deathDetails = formatCardEvent(card.death);
  const death =
    deathDetails.date || deathDetails.place
      ? `${deathDetails.date || 'Unknown date'} - ${deathDetails.place || 'Unknown place'}`
      : 'Unknown';

  return { birth, death };
}

export interface SessionClientOptions {
  sessionId?: string;
  fsAnid?: string;
  cookies?: string;
}

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36';

export class FamilySearchSessionClient {
  private cookies: string;

  constructor(options: SessionClientOptions) {
    this.cookies = options.cookies || buildCookieHeader(options.sessionId, options.fsAnid);
  }

  isAuthenticated(): boolean {
    return Boolean(this.cookies);
  }

  setSession(sessionId: string, fsAnid?: string, cookies?: string): void {
    this.cookies = cookies || buildCookieHeader(sessionId, fsAnid);
  }

  private cookieHeader(): string {
    return this.cookies;
  }

  private async request<T>(
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    if (!this.cookies) {
      throw new FamilySearchSessionError('Not authenticated. Set a browser session cookie first.');
    }

    const url = new URL(path.startsWith('http') ? path : `${BASE_URL}${path}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const started = Date.now();
    const logPath = url.pathname;
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          Accept: 'application/json',
          Cookie: this.cookieHeader(),
          Referer: 'https://www.familysearch.org/en/',
          'User-Agent': BROWSER_USER_AGENT,
          ...extraHeaders,
        },
        // Without a timeout a stalled FamilySearch response (bot protection, network) hangs the tool call forever.
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      logRequest({ path: logPath, params, ms: Date.now() - started, error: String(error) });
      throw error;
    }

    const text = await response.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      logRequest({ path: logPath, params, status: response.status, ms: Date.now() - started, error: text.slice(0, 300) });
      throw new FamilySearchSessionError(
        `Invalid JSON response (${response.status}) from ${path}: ${text.slice(0, 200)}`,
        response.status,
      );
    }

    if (!response.ok) {
      const bodyMessage =
        typeof data === 'object' && data !== null && 'message' in data
          ? String((data as { message?: string }).message)
          : text.trim();
      // An empty error body used to surface as "{}"; report the HTTP status instead.
      const message = bodyMessage
        ? `HTTP ${response.status}: ${bodyMessage.slice(0, 300)}`
        : `HTTP ${response.status} ${response.statusText || ''}`.trim();
      logRequest({ path: logPath, params, status: response.status, ms: Date.now() - started, error: message });
      throw new FamilySearchSessionError(message, response.status);
    }

    const results =
      typeof data === 'object' && data !== null && 'results' in data
        ? Number((data as { results?: number }).results)
        : undefined;
    logRequest({ path: logPath, params, status: response.status, ms: Date.now() - started, results });

    if (
      typeof data === 'object' &&
      data !== null &&
      'status' in data &&
      (data as { status?: string }).status === 'UNAUTHORIZED'
    ) {
      throw new FamilySearchSessionError(String((data as { message?: string }).message || 'Session expired'), 401);
    }

    if (
      typeof data === 'object' &&
      data !== null &&
      'errorCode' in data &&
      String((data as { errorCode?: string | number }).errorCode) === '15'
    ) {
      throw new FamilySearchSessionError(
        'Request blocked by FamilySearch security (error 15). Re-run login-with-browser to refresh cookies.',
        403,
      );
    }

    return data as T;
  }

  async validateSession(): Promise<{ displayName: string; personId: string; cisId: string }> {
    // Identity comes from the session itself, never from the previously saved config: otherwise cookies of
    // another account would be "confirmed" with the old user's name and person ID.
    const sessionId = this.cookies.match(/(?:^|;\s*)fssessionid=([^;]+)/)?.[1];
    if (sessionId) {
      try {
        const data = await this.request<{
          users?: Array<{ displayName?: string; contactName?: string; personId?: string; id?: string }>;
        }>('/platform/users/current', undefined, {
          Accept: 'application/x-fs-v1+json',
          Authorization: `Bearer ${sessionId}`,
        });
        const user = data.users?.[0];
        if (user) {
          return {
            displayName: user.displayName || user.contactName || 'Authenticated FamilySearch user',
            personId: user.personId || '',
            cisId: user.id || '',
          };
        }
      } catch (error) {
        // An expired session must not be masked by the search fallback below.
        if (error instanceof FamilySearchSessionError && (error.statusCode === 401 || error.statusCode === 403)) {
          throw error;
        }
      }
    }
    const data = await this.request<{
      entries?: Array<{
        content?: {
          gedcomx?: {
            persons?: Array<{
              id?: string;
              names?: Array<{ nameForms?: Array<{ fullText?: string }> }>;
            }>;
          };
        };
      }>;
    }>('/service/search/tree/v2/personas', {
      count: 1,
      offset: 0,
      'q.givenName': 'John',
      'q.surname': 'Smith',
    });

    if (!data.entries?.length) {
      throw new FamilySearchSessionError('Session cookie is invalid or expired', 401);
    }

    return { displayName: 'Authenticated FamilySearch user', personId: '', cisId: '' };
  }

  async searchPersons(params: {
    name?: string;
    birthDate?: string;
    birthPlace?: string;
    deathDate?: string;
    deathPlace?: string;
    gender?: 'MALE' | 'FEMALE';
    limit?: number;
  }) {
    const query: Record<string, string | number> = {
      count: params.limit || 10,
      offset: 0,
      'm.defaultFacets': 'on',
    };

    if (params.name) {
      const parts = params.name.trim().split(/\s+/);
      if (parts.length === 1) {
        query['q.surname'] = parts[0];
      } else {
        query['q.givenName'] = parts.slice(0, -1).join(' ');
        query['q.surname'] = parts[parts.length - 1];
      }
    }

    if (params.birthDate) query['q.birthLikeDate.from'] = params.birthDate;
    if (params.birthPlace) query['q.birthLikePlace'] = params.birthPlace;
    if (params.deathDate) query['q.deathLikeDate.from'] = params.deathDate;
    if (params.deathPlace) query['q.deathLikePlace'] = params.deathPlace;
    if (params.gender) query['q.sex'] = params.gender === 'MALE' ? 'Male' : 'Female';

    const data = await this.request<{
      entries?: Array<{
        id?: string;
        title?: string;
        content?: {
          gedcomx?: {
            persons?: Array<{
              gender?: { type?: string };
              names?: Array<{ nameForms?: Array<{ fullText?: string }> }>;
              facts?: Array<{
                type?: string;
                date?: { original?: string };
                place?: { original?: string };
              }>;
            }>;
          };
        };
      }>;
    }>('/service/search/tree/v2/personas', query);

    return (data.entries || []).map((entry) => {
      const person = entry.content?.gedcomx?.persons?.[0];
      const birthEvent = person?.facts?.find((fact) => fact.type === 'http://gedcomx.org/Birth');
      const deathEvent = person?.facts?.find((fact) => fact.type === 'http://gedcomx.org/Death');

      return {
        id: entry.id || 'Unknown',
        name: person?.names?.[0]?.nameForms?.[0]?.fullText || entry.title || 'Unknown',
        gender: person?.gender?.type?.replace('http://gedcomx.org/', '') || 'Unknown',
        birth: birthEvent
          ? `${birthEvent.date?.original || 'Unknown date'} - ${birthEvent.place?.original || 'Unknown place'}`
          : 'Unknown',
        death: deathEvent
          ? `${deathEvent.date?.original || 'Unknown date'} - ${deathEvent.place?.original || 'Unknown place'}`
          : 'Unknown',
      };
    });
  }

  async getPersonCard(personId: string): Promise<PersonCard> {
    return this.request<PersonCard>(`/service/tree/tree-data/v8/person/${personPath(personId)}/card`, { treeId: 'PRIVATE' });
  }

  async getPersonDetails(personId: string) {
    const [card, notes] = await Promise.all([
      this.getPersonCard(personId),
      this.request<{ notes?: unknown[] }>(`/service/tree/tree-data/v8/person/${personPath(personId)}/notes/all`).catch(() => ({ notes: [] })),
    ]);

    return { card, notes: notes.notes || [] };
  }

  async getFamilyMembers(personId: string) {
    return this.request<{
      parents?: Array<{
        parent1?: PersonSummary;
        parent2?: PersonSummary;
        children?: FamilyChild[];
      }>;
      spouses?: Array<{
        spouse1?: PersonSummary;
        spouse2?: PersonSummary;
        children?: FamilyChild[];
        event?: { details?: { date?: { original?: string }; place?: { localizedText?: string } } };
      }>;
    }>(`/service/tree/tree-data/r9/family-members/person/${personPath(personId)}`, {
      includePhotos: true,
      treeId: 'PRIVATE',
    });
  }

  async getAncestors(personId: string, generations = 4) {
    const gens = Math.min(Math.max(generations, 1), 8);
    const data = await this.request<{ ancestors?: AncestorGeneration[][] }>(
      `/service/tree/tree-data/r9/portrait-pedigree/${personPath(personId)}`,
      {
        numGenerations: gens,
        treeId: 'PRIVATE',
        includePhotos: false,
        includeTempleRollupStatus: false,
        includeFullHasSiblings: true,
        includeRecordHints: false,
        includeSpouseAncestry: false,
      },
    );

    const lines: string[] = [];
    const seen = new Set<string>([personId]);
    const formatPerson = (person?: PersonSummary) => {
      if (!person) return 'Unknown';
      const year = birthYear(person.lifespan) || person.birth?.date?.match(/\d{4}/)?.[0] || '?';
      return `${person.name || 'Unknown'} (${year}) [${person.id || '?'}]`;
    };
    const addAncestor = (person: PersonSummary | undefined, generation: number) => {
      if (!person?.id || seen.has(person.id)) return;
      seen.add(person.id);
      const prefix = '  '.repeat(generation);
      const relation = person.gender === 'FEMALE' ? 'Mother' : person.gender === 'MALE' ? 'Father' : 'Ancestor';
      lines.push(`${prefix}${relation}: ${formatPerson(person)}`);
    };

    if (!data.ancestors?.length) {
      return [`No ancestors found for person ${personId}`];
    }

    const rootCouple = data.ancestors[0]?.[0];
    const rootPerson = rootCouple?.parent1?.id === personId ? rootCouple.parent1 : rootCouple?.parent2;
    lines.push(`Root: ${formatPerson(rootPerson || { id: personId, name: 'Unknown' })}`);

    for (let generation = 1; generation < data.ancestors.length; generation++) {
      const couples = data.ancestors[generation] || [];
      for (const couple of couples) {
        addAncestor(couple.parent1, generation);
        addAncestor(couple.parent2, generation);
      }
    }

    return lines;
  }

  async getDescendants(personId: string, generations = 2) {
    const gens = Math.min(Math.max(generations, 1), 3);
    const lines: string[] = [];
    const visited = new Set<string>();

    const formatPerson = (person?: PersonSummary) => {
      if (!person) return 'Unknown';
      const year = birthYear(person.lifespan) || '?';
      return `${person.name || 'Unknown'} (${year}) [${person.id || '?'}]`;
    };

    const walk = async (currentId: string, depth: number, prefix: string) => {
      if (depth > gens || visited.has(currentId)) return;
      visited.add(currentId);

      const family = await this.getFamilyMembers(currentId);
      const children = new Map<string, PersonSummary>();

      for (const spouseGroup of family.spouses || []) {
        for (const entry of spouseGroup.children || []) {
          // The family-members service wraps each child: { child: { id, name, lifespan, ... } }.
          const child = entry.child ?? entry;
          if (child.id) children.set(child.id, child);
        }
      }

      // Only children of the person's own couples; family.parents[].children are the person's siblings.
      for (const child of children.values()) {
        lines.push(`${prefix}Child: ${formatPerson(child)}`);
        if (depth < gens && child.id) {
          await walk(child.id, depth + 1, prefix + '  ');
        }
      }
    };

    const root = await this.getPersonCard(personId);
    lines.push(`Root: ${formatPerson({ id: personId, name: root.name, lifespan: root.lifespan })}`);
    await walk(personId, 1, '');

    if (lines.length === 1) {
      lines.push('  No descendants found.');
    }

    return lines;
  }

  async searchRecords(params: {
    givenName?: string;
    surname?: string;
    birthDate?: string;
    birthPlace?: string;
    deathDate?: string;
    deathPlace?: string;
    collectionId?: string;
    limit?: number;
  }) {
    const query: Record<string, string | number> = {
      count: params.limit || 10,
      offset: 0,
      'm.defaultFacets': 'on',
      'm.facetNestCollectionInCategory': 'on',
      'm.queryRequireDefault': 'on',
    };

    if (params.givenName) query['q.givenName'] = params.givenName;
    if (params.surname) query['q.surname'] = params.surname;
    if (params.birthDate) query['q.birthLikeDate.from'] = params.birthDate;
    if (params.birthPlace) query['q.birthLikePlace'] = params.birthPlace;
    if (params.deathDate) query['q.deathLikeDate.from'] = params.deathDate;
    if (params.deathPlace) query['q.deathLikePlace'] = params.deathPlace;
    if (params.collectionId) query['f.collectionId'] = params.collectionId;

    const data = await this.request<{
      entries?: Array<{
        id?: string;
        title?: string;
        content?: {
          gedcomx?: {
            description?: string | { title?: string };
            sourceDescriptions?: Array<{
              id?: string;
              resourceType?: string;
              titles?: Array<{ value?: string }>;
            }>;
            persons?: Array<{
              id?: string;
              gender?: { type?: string };
              names?: Array<{ nameForms?: Array<{ fullText?: string }> }>;
              facts?: Array<{
                type?: string;
                date?: { original?: string };
                place?: { original?: string };
              }>;
            }>;
          };
        };
      }>;
    }>('/service/search/hr/v2/personas', query);

    return (data.entries || []).map((record) => {
      const gedcomx = record.content?.gedcomx;
      // `description` points at the matched persona ("#src_p_<personId>"); in household
      // records (e.g. censuses) that is not necessarily the first person in the list.
      const descriptionRef = typeof gedcomx?.description === 'string' ? gedcomx.description : '';
      const matchedId = descriptionRef.startsWith('#src_p_') ? descriptionRef.slice('#src_p_'.length) : '';
      const primaryPerson =
        gedcomx?.persons?.find((person) => matchedId && person.id === matchedId) || gedcomx?.persons?.[0];
      // The collection title lives in sourceDescriptions, not in `description`.
      const collectionTitle =
        gedcomx?.sourceDescriptions?.find((source) => source.resourceType === 'http://gedcomx.org/Collection')
          ?.titles?.[0]?.value ||
        (typeof gedcomx?.description === 'object' ? gedcomx.description?.title : undefined);
      const birthFact = primaryPerson?.facts?.find((fact) => fact.type === 'http://gedcomx.org/Birth');
      const deathFact = primaryPerson?.facts?.find((fact) => fact.type === 'http://gedcomx.org/Death');

      return {
        id: record.id || 'Unknown',
        name: primaryPerson?.names?.[0]?.nameForms?.[0]?.fullText || record.title || 'Unknown',
        gender: primaryPerson?.gender?.type?.replace('http://gedcomx.org/', '') || 'Unknown',
        birth: birthFact
          ? `${birthFact.date?.original || 'Unknown date'} - ${birthFact.place?.original || 'Unknown place'}`
          : 'Unknown',
        death: deathFact
          ? `${deathFact.date?.original || 'Unknown date'} - ${deathFact.place?.original || 'Unknown place'}`
          : 'Unknown',
        collection: collectionTitle || 'Unknown collection',
      };
    });
  }
}

interface PersonSummary {
  id?: string;
  name?: string;
  gender?: string;
  lifespan?: string;
  birth?: { date?: string; place?: string };
}

type FamilyChild = PersonSummary & { child?: PersonSummary };

interface AncestorGeneration {
  parent1?: PersonSummary;
  parent2?: PersonSummary;
}

function buildCookieHeader(sessionId?: string, fsAnid?: string): string {
  const parts: string[] = [];
  if (sessionId) parts.push(`fssessionid=${sessionId}`);
  if (fsAnid) parts.push(`fs_anid=${fsAnid}`);
  return parts.join('; ');
}
