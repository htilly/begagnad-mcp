
export interface Env {
  TRADERA_APP_ID: string;
  TRADERA_APP_KEY: string;
  TRADERA_RATE_LIMIT_MAX_CALLS?: string;
  TRADERA_RATE_LIMIT_WINDOW_MS?: string;
}

export interface UnifiedItem {
  id: string;
  title: string;
  description: string;
  price: number | null;
  currency: string;
  location: string;
  url: string;
  images: string[];
  condition: string | null;
  seller: {
    name: string;
    rating: number | null;
  };
  endDate: string | null;
  source: "blocket" | "tradera";
  itemType?: string;
}

const DEFAULT_TRADERA_RATE_LIMIT_MAX_CALLS = 100;
const DEFAULT_TRADERA_RATE_LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const traderaRequestTimestamps: number[] = [];
let traderaRateLimitStore: {
  load: () => number[];
  save: (timestamps: number[]) => void;
} | null = null;
let traderaRateLimitStoreLoaded = false;

export function configureTraderaRateLimitStore(store: {
  load: () => number[];
  save: (timestamps: number[]) => void;
}) {
  traderaRateLimitStore = store;
  traderaRateLimitStoreLoaded = false;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getTraderaLimitConfig(env: Env) {
  return {
    maxCalls: parsePositiveInt(env.TRADERA_RATE_LIMIT_MAX_CALLS, DEFAULT_TRADERA_RATE_LIMIT_MAX_CALLS),
    windowMs: parsePositiveInt(env.TRADERA_RATE_LIMIT_WINDOW_MS, DEFAULT_TRADERA_RATE_LIMIT_WINDOW_MS),
  };
}

function pruneTraderaRequests(windowMs: number, now: number) {
  loadStoredTraderaRequests();
  const cutoff = now - windowMs;
  while (traderaRequestTimestamps.length > 0 && traderaRequestTimestamps[0] <= cutoff) {
    traderaRequestTimestamps.shift();
  }
}

function loadStoredTraderaRequests() {
  if (!traderaRateLimitStore || traderaRateLimitStoreLoaded) return;
  traderaRequestTimestamps.splice(0, traderaRequestTimestamps.length, ...traderaRateLimitStore.load());
  traderaRateLimitStoreLoaded = true;
}

function saveStoredTraderaRequests() {
  if (!traderaRateLimitStore) return;
  traderaRateLimitStore.save(traderaRequestTimestamps);
}

export function getTraderaRateLimitState(env: Env, now: number = Date.now()) {
  const { maxCalls, windowMs } = getTraderaLimitConfig(env);
  pruneTraderaRequests(windowMs, now);
  const oldest = traderaRequestTimestamps[0] ?? null;
  const remaining = Math.max(0, maxCalls - traderaRequestTimestamps.length);

  return {
    limit: maxCalls,
    windowMs,
    used: traderaRequestTimestamps.length,
    remaining,
    resetAt: oldest === null ? null : oldest + windowMs,
  };
}

function reserveTraderaCall(env: Env) {
  const now = Date.now();
  const state = getTraderaRateLimitState(env, now);

  if (state.remaining <= 0) {
    const reset = state.resetAt ? new Date(state.resetAt).toISOString() : "unknown";
    throw new Error(
      `Tradera API rate limit reached locally: ${state.limit} calls per ${Math.round(state.windowMs / 3_600_000)}h. Resets at ${reset}.`,
    );
  }

  traderaRequestTimestamps.push(now);
  saveStoredTraderaRequests();
}

async function fetchTradera(url: string, env: Env, init?: RequestInit): Promise<Response> {
  reserveTraderaCall(env);
  const response = await fetch(url, init);

  if (response.status === 429) {
    const state = getTraderaRateLimitState(env);
    throw new Error(
      `Tradera API rate limit exceeded by Tradera (HTTP 429). Local usage: ${state.used}/${state.limit} calls.`,
    );
  }

  return response;
}

export async function searchBlocket(
  query: string,
  limit: number = 20,
): Promise<UnifiedItem[]> {
  const url = `https://blocket-api.se/v1/search?query=${encodeURIComponent(query)}`;

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Blocket API error: ${response.status} ${response.statusText}`);
  }

  const data = (await response.json()) as any;

  if (!data.docs || !Array.isArray(data.docs)) {
    return [];
  }

  return data.docs.slice(0, limit).map((item: any) => ({
    id: String(item.id || item.ad_id || ""),
    title: item.heading || item.subject || "",
    description: "",
    price: item.price?.amount || null,
    currency: item.price?.currency_code || "SEK",
    location: item.location || "",
    url: item.canonical_url || "",
    images: item.image_urls || [],
    condition: null,
    seller: { name: "", rating: null },
    endDate: item.timestamp ? new Date(item.timestamp).toISOString() : null,
    source: "blocket" as const,
  }));
}

export async function getBlocketItem(adId: string): Promise<UnifiedItem> {
  const url = `https://blocket-api.se/v1/ad/recommerce?id=${adId}`;

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Blocket API error: ${response.status} ${response.statusText}`);
  }

  const item = (await response.json()) as any;

  if (!item) {
    throw new Error(`Item not found: ${adId}`);
  }

  return {
    id: String(item.id || item.ad_id || ""),
    title: item.heading || item.subject || "",
    description: item.body || "",
    price: item.price?.amount || null,
    currency: item.price?.currency_code || "SEK",
    location: item.location || "",
    url: item.canonical_url || "",
    images: item.image_urls || [],
    condition: null,
    seller: { name: "", rating: null },
    endDate: item.timestamp ? new Date(item.timestamp).toISOString() : null,
    source: "blocket" as const,
  };
}

const TRADERA_BASE_URL = "https://api.tradera.com/v4";

function traderaHeaders(env: Env): Record<string, string> {
  return {
    "X-App-Id": env.TRADERA_APP_ID,
    "X-App-Key": env.TRADERA_APP_KEY,
    Accept: "application/json",
  };
}

export async function searchTradera(
  query: string,
  env: Env,
  pageNumber: number = 1,
): Promise<UnifiedItem[]> {
  const url = `${TRADERA_BASE_URL}/search?query=${encodeURIComponent(query)}&categoryId=0&pageNumber=${pageNumber}&orderBy=Relevance`;

  const response = await fetchTradera(url, env, { headers: traderaHeaders(env) });
  if (!response.ok) {
    throw new Error(`Tradera API error: ${response.status} ${response.statusText}`);
  }

  const result = (await response.json()) as any;
  const items: any[] = Array.isArray(result?.items) ? result.items : [];

  return items.map((item: any) => {
    const images = (item.imageLinks || [])
      .filter((link: any) => link.format === "normal")
      .map((link: any) => link.url)
      .filter(Boolean);

    const conditionValue = (item.attributeValues?.termAttributeValues || []).find(
      (attr: any) => attr.name === "condition",
    )?.values?.[0];

    return {
      id: item.id != null ? String(item.id) : "",
      title: item.shortDescription || "",
      description: item.longDescription || "",
      price: item.buyItNowPrice ?? item.maxBid ?? item.nextBid ?? null,
      currency: "SEK",
      location: "",
      url: item.itemUrl || "",
      images,
      condition: conditionValue || null,
      seller: {
        name: item.sellerAlias || "",
        rating: typeof item.sellerDsrAverage === "number" ? item.sellerDsrAverage : null,
      },
      endDate: item.endDate || null,
      source: "tradera" as const,
      itemType: item.itemType != null ? String(item.itemType) : "",
    };
  });
}

const TRADERA_ITEM_TYPES: Record<number, string> = {
  1: "Auction",
  3: "PureBuyItNow",
  4: "ShopItem",
  5: "ContactOnly",
};

export async function getTraderaItem(itemId: string, env: Env): Promise<UnifiedItem> {
  const url = `${TRADERA_BASE_URL}/items/${encodeURIComponent(itemId)}`;

  const response = await fetchTradera(url, env, { headers: traderaHeaders(env) });
  if (response.status === 404) {
    throw new Error(`Item not found: ${itemId}`);
  }
  if (!response.ok) {
    throw new Error(`Tradera API error: ${response.status} ${response.statusText}`);
  }

  const item = (await response.json()) as any;

  if (!item) {
    throw new Error(`Item not found: ${itemId}`);
  }

  const images = (item.detailedImageLinks || [])
    .filter((link: any) => link.format === "normal")
    .map((link: any) => link.url)
    .filter(Boolean);

  const conditionValue = (item.attributeValues?.termAttributeValues || []).find(
    (attr: any) => attr.id === 121,
  )?.values?.[0];

  return {
    id: item.id != null ? String(item.id) : "",
    title: item.shortDescription || "",
    description: (item.longDescription || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">"),
    price: item.maxBid ?? item.nextBid ?? null,
    currency: "SEK",
    location: item.seller?.city || "",
    url: item.itemLink || "",
    images,
    condition: conditionValue || null,
    seller: {
      name: item.seller?.alias || "",
      rating: typeof item.seller?.totalRating === "number" ? item.seller.totalRating : null,
    },
    endDate: item.endDate || null,
    source: "tradera" as const,
    itemType: TRADERA_ITEM_TYPES[item.itemType] ?? (item.itemType != null ? String(item.itemType) : ""),
  };
}

export async function checkTraderaConnectivity(env: Env, init?: RequestInit): Promise<number> {
  const url = `${TRADERA_BASE_URL}/search?query=test&categoryId=0&pageNumber=1&orderBy=Relevance`;
  const response = await fetchTradera(url, env, {
    ...init,
    headers: { ...traderaHeaders(env), ...(init?.headers as Record<string, string> | undefined) },
  });
  return response.status;
}
