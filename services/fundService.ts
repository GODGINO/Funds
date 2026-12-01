import { FundDataPoint, RealTimeData, IndexData, MarketDataPoint, TurnoverResult } from '../types';
import { updateGistFiles, MARKET_HISTORY_FILENAME } from './gistService';
import { HQCODE_MAP } from './hqcodeMap';

function parseHtmlTable(htmlContent: string): FundDataPoint[] {
    const data: FundDataPoint[] = [];
    const tableRegex = /<table class='w782 comm lsjz'>.*?<tbody>(.*?)<\/tbody>.*?<\/table>/s;
    const rowRegex = /<tr>(.*?)<\/tr>/gs;
    const cellRegex = /<td.*?>(.*?)<\/td>/gs;

    const tableMatch = htmlContent.match(tableRegex);
    if (!tableMatch || !tableMatch[1]) {
        return [];
    }
    
    const tableBody = tableMatch[1];
    let rowMatch;
    while ((rowMatch = rowRegex.exec(tableBody)) !== null) {
        const rowContent = rowMatch[1];
        const cells: string[] = [];
        let cellMatch;
        while ((cellMatch = cellRegex.exec(rowContent)) !== null) {
            cells.push(cellMatch[1].replace(/<[^>]*>/g, '').trim());
        }

        if (cells.length >= 4) {
             const unitNAV = parseFloat(cells[1]);
             if (isNaN(unitNAV) || unitNAV === 0) continue; 

            data.push({
                date: cells[0],
                unitNAV: unitNAV,
                cumulativeNAV: parseFloat(cells[2]),
                dailyGrowthRate: cells[3],
                subscriptionStatus: cells[4] || 'N/A',
                redemptionStatus: cells[5] || 'N/A',
                dividendDistribution: cells[6] || 'N/A',
            });
        }
    }
    return data;
}

// Fallback function for fund details
let fundDetailsFallbackPromise: Promise<void> = Promise.resolve();

function fetchFundDetailsFallback(code: string): Promise<{ name: string; realTimeData?: undefined }> {
    const fetchPromise = () => new Promise<{ name: string; realTimeData?: undefined }>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = `https://fund.eastmoney.com/pingzhongdata/${code}.js?v=${new Date().getTime()}`;
        script.charset = 'gbk';

        script.onload = () => {
            document.head.removeChild(script);
            const fundName = (window as any).fS_name;
            
            const varsToClean = ['ishb', 'fS_name', 'fS_code', 'fund_sourceRate', 'fund_Rate', 'fund_minsg', 'stockCodes', 'zqCodes', 'stockCodesNew', 'zqCodesNew', 'syl_1n', 'syl_6y', 'syl_3y', 'syl_1y', 'Data_fundSharesPositions', 'Data_netWorthTrend'];
            varsToClean.forEach(v => {
                try {
                    if ((window as any)[v] !== undefined) delete (window as any)[v];
                } catch (e) {
                    (window as any)[v] = undefined;
                }
            });

            if (fundName) {
                resolve({ name: fundName, realTimeData: undefined });
            } else {
                reject(new Error(`Could not parse fallback fund details for ${code}.`));
            }
        };

        script.onerror = () => {
            if (script.parentNode) {
                script.parentNode.removeChild(script);
            }
            reject(new Error(`Failed to fetch fallback fund details for ${code}.`));
        };

        document.head.appendChild(script);
    });

    const result = fundDetailsFallbackPromise.then(() => fetchPromise());
    fundDetailsFallbackPromise = result.then(() => {}, () => {}); 
    return result;
}

const activeRequests = new Map<string, (data: any) => void>();

if (!(window as any).jsonpgz) {
    (window as any).jsonpgz = (data: any) => {
        const code = data?.fundcode;
        if (code && activeRequests.has(code)) {
            const handler = activeRequests.get(code);
            if (handler) {
                handler(data);
            }
        }
    };
}

if (!(window as any)._fundDetailsCache) {
    (window as any)._fundDetailsCache = {};
}
const fundDetailsCache: { [code: string]: { name: string; realTimeData?: RealTimeData } } = (window as any)._fundDetailsCache;



// 2026-12-01 Netlify 函数调用量治理：新浪备用源批量合并 + 60 秒前端缓存。
// 同一事件循环内（40ms 窗口）请求的所有代码合并成一次 /fu 调用（每次最多 80 只），
// 代码排序后拼 URL、不加时间戳，配合函数端 CDN 缓存，多页面、多次刷新在 60 秒内只算一次调用。
const SINA_CACHE_MS = 60 * 1000;
const _sinaCache: { [code: string]: { ts: number; q: any } } = {};
let _sinaPending: { [code: string]: Array<{ resolve: (q: any) => void; reject: (e: any) => void }> } = {};
let _sinaTimer: ReturnType<typeof setTimeout> | null = null;
function _sinaFlush(): void {
    const pending = _sinaPending; _sinaPending = {}; _sinaTimer = null;
    const codes = Object.keys(pending).sort();
    for (let i = 0; i < codes.length; i += 80) {
        const chunk = codes.slice(i, i + 80);
        fetch(`/.netlify/functions/fu?codes=${chunk.join(',')}`)
            .then(r => (r.ok ? r.json() : Promise.reject(new Error(`fu HTTP ${r.status}`))))
            .then((j: any) => {
                const ts = Date.now();
                for (const c of chunk) {
                    const q = j ? j[c] : undefined;
                    _sinaCache[c] = { ts, q };
                    pending[c].forEach(p => p.resolve(q));
                }
            })
            .catch(e => { for (const c of chunk) pending[c].forEach(p => p.reject(e)); });
    }
}
function sinaBatchGet(code: string): Promise<any> {
    const hit = _sinaCache[code];
    if (hit && Date.now() - hit.ts < SINA_CACHE_MS) return Promise.resolve(hit.q);
    return new Promise((resolve, reject) => {
        (_sinaPending[code] = _sinaPending[code] || []).push({ resolve, reject });
        if (!_sinaTimer) _sinaTimer = setTimeout(_sinaFlush, 40);
    });
}

// 2026-07-21 实时估值换源：东财 fundgz.1234567.com.cn 已下线(301→notfound，行业性下架盘中估值)。
// 新源：同花顺 gz-fund.10jqka.com.cn 分钟级估值(逆向自 Fishing Funds 同花顺-爱基金源)。
// 返回 JS 全局变量赋值(vm_fd_{hqcode}='...')，天生适配 script 标签注入绕 CORS(同旧 JSONP 方式)。
// 格式: vm_fd_X='prevDate;0930-1130,1300-1500|YYYY-MM-DD~prevClose~HHMM,gsz,prevClose,x;HHMM,...'
export function fetchFundDetails(code: string): Promise<{ name: string; realTimeData?: RealTimeData }> {
    const fetchPrimary = () => new Promise<{ name: string; realTimeData?: RealTimeData }>((resolve, reject) => {
        const entry = HQCODE_MAP[code];
        const cachedName = entry?.name || fundDetailsCache[code]?.name || code;
        if (!entry) {
            // 映射缺失(新基金)：无实时估值但不阻塞，走 fallback 缓存逻辑
            reject(new Error('no_hqcode_mapping'));
            return;
        }
        const varName = `vm_fd_${entry.hqcode}`;
        const now = new Date();
        const mmdd = `${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
        const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

        const script = document.createElement('script');
        script.src = `https://gz-fund.10jqka.com.cn/?module=api&controller=index&action=chart&info=${varName}&start=${mmdd}&_=${Date.now()}`;
        script.charset = 'utf-8';
        // 2026-11-05 同花顺常无响应挂起：3 秒未返回即判失败，交给下方新浪备用源
        const timer = setTimeout(() => {
            script.onload = script.onerror = null;
            document.head.removeChild(script);
            reject(new Error('timeout'));
        }, 3000);
        script.onload = () => {
            clearTimeout(timer);
            document.head.removeChild(script);
            try {
                const payload: string = (window as any)[varName];
                delete (window as any)[varName];
                if (!payload || payload.indexOf('|') < 0) { reject(new Error('no_fund_details')); return; }
                const seg = payload.slice(payload.indexOf('|') + 1);   // YYYY-MM-DD~prevClose~points
                const parts = seg.split('~');
                if (parts.length < 3) { reject(new Error('no_fund_details')); return; }
                const dataDate = parts[0];
                const prevClose = parseFloat(parts[1]);
                const points = parts.slice(2).join('~').split(';').filter(Boolean);
                // 仅当估值日期=今日才算有效盘中估值(防昨日残留)；非交易时段返回昨日数据 → 视为无实时估值
                if (dataDate !== today || !points.length || !isFinite(prevClose) || prevClose <= 0) {
                    resolve({ name: cachedName, realTimeData: undefined });
                    return;
                }
                const last = points[points.length - 1].split(',');
                const hhmm = last[0] || '';
                const gsz = parseFloat(last[1]);
                if (!isFinite(gsz) || gsz <= 0) { resolve({ name: cachedName, realTimeData: undefined }); return; }
                const realTimeData: RealTimeData = {
                    estimatedNAV: gsz,
                    estimatedChange: ((gsz / prevClose - 1) * 100).toFixed(2),
                    estimationTime: `${dataDate} ${hhmm.slice(0, 2)}:${hhmm.slice(2)}`,
                };
                resolve({ name: cachedName, realTimeData });
            } catch (e) {
                reject(new Error('timeout_or_parse_error'));
            }
        };
        script.onerror = () => {
            clearTimeout(timer);
            document.head.removeChild(script);
            reject(new Error('network_error'));
        };
        document.head.appendChild(script);
    });

    // 2026-10-09 备用源：同花顺当日不推盘中点时，经 Netlify Function 代理新浪 fu_ 估值（浏览器直连会 403）。
    // 2026-12-01 降调用量：改为批量（sinaBatchGet 把同一轮的所有代码合并成一次请求）+ 前端 60 秒缓存。
    const fetchSina = (): Promise<{ name: string; realTimeData?: RealTimeData }> => {
        const cachedName = HQCODE_MAP[code]?.name || fundDetailsCache[code]?.name || code;
        const now = new Date();
        const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        return sinaBatchGet(code).then((q: any) => {
                if (!q || q.dataDate !== today) return { name: cachedName, realTimeData: undefined };
                const realTimeData: RealTimeData = { estimatedNAV: q.estimatedNAV, estimatedChange: q.estimatedChange, estimationTime: q.estimationTime };
                return { name: q.name || cachedName, realTimeData };
            });
    };

    const robustFetch = fetchPrimary().then(details => {
        if (details.realTimeData) { fundDetailsCache[code] = details; return details; }
        // 主源无今日盘中点 → 试新浪；新浪也没有则保留主源结果（名称有效、无估值）
        return fetchSina().then(d => { fundDetailsCache[code] = d.realTimeData ? d : details; return fundDetailsCache[code]; })
            .catch(() => { fundDetailsCache[code] = details; return details; });
    }).catch(() => fetchSina().catch(() => undefined).then(sina => {
        // 主源请求失败 → 同样先试新浪，避免空白或停留在旧估值
        if (sina?.realTimeData) { fundDetailsCache[code] = sina; return sina; }
        const cachedData = fundDetailsCache[code];
        if (cachedData && cachedData.realTimeData) {
            return cachedData;
        }
        return fetchFundDetailsFallback(code).then(fallbackDetails => {
             fundDetailsCache[code] = fallbackDetails;
             return fallbackDetails;
        });
    }));

    return robustFetch;
}

// 2026-07-16 历史请求并行化：新接口用唯一 callback 名，已无 window.apidata 全局变量冲突，
// 故去掉原全局串行队列 fundDataPagePromise，改为「最多同时 N 个」的轻量并发限流（防东财限频）。
const HISTORY_CONCURRENCY = 10;
let _histActive = 0;
const _histQueue: Array<() => void> = [];
function _histAcquire(): Promise<void> {
    if (_histActive < HISTORY_CONCURRENCY) { _histActive++; return Promise.resolve(); }
    return new Promise<void>(res => _histQueue.push(res));
}
function _histRelease(): void {
    const next = _histQueue.shift();
    if (next) { next(); } else { _histActive--; } // 有等待者则直接转让槽位、活跃数不变
}

// 2026-07-16 数据源迁移：东财旧接口 fund.eastmoney.com/f10/F10DataApi.aspx 已下线（302→空）。
// 改用新 JSON 接口 api.fund.eastmoney.com/f10/lsjz，无 CORS 头故仍走 JSONP（callback=）绕过跨域。
// 输出结构与原 parseHtmlTable 完全一致（同 7 字段），其余分页/重试/合并逻辑不变。
function parseLsjzList(list: any[]): FundDataPoint[] {
    const data: FundDataPoint[] = [];
    if (!Array.isArray(list)) return data;
    for (const it of list) {
        const unitNAV = parseFloat(it && it.DWJZ);
        if (isNaN(unitNAV) || unitNAV === 0) continue;
        const zzl = (it.JZZZL === null || it.JZZZL === undefined || it.JZZZL === '') ? '' : `${it.JZZZL}%`;
        const fh = (it.FHSP && String(it.FHSP).trim()) ? String(it.FHSP).trim() : 'N/A';
        data.push({
            date: it.FSRQ,
            unitNAV: unitNAV,
            cumulativeNAV: parseFloat(it.LJJZ),
            dailyGrowthRate: zzl,
            subscriptionStatus: it.SGZT || 'N/A',
            redemptionStatus: it.SHZT || 'N/A',
            dividendDistribution: fh,
        });
    }
    return data;
}

function fetchEastmoneyPage(url: string): Promise<FundDataPoint[]> {
    const fetchPromise = () => new Promise<FundDataPoint[]>((resolve, reject) => {
        // JSONP：新接口返回 CB({Data:{LSJZList:[...]}})，用唯一回调名捕获后解析
        const cbName = `__ginosLsjz_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
        const script = document.createElement('script');
        let settled = false;
        const cleanup = () => {
            if (script.parentNode) { script.parentNode.removeChild(script); }
            try { delete (window as any)[cbName]; } catch { (window as any)[cbName] = undefined; }
        };
        (window as any)[cbName] = (json: any) => {
            settled = true;
            const list = (json && json.Data && Array.isArray(json.Data.LSJZList)) ? json.Data.LSJZList : [];
            cleanup();
            resolve(parseLsjzList(list));
        };
        const sep = url.includes('?') ? '&' : '?';
        script.src = `${url}${sep}callback=${cbName}`;
        script.charset = 'utf-8';
        script.onload = () => {
            // 正常时回调已 resolve；兜底：脚本执行完仍未回调则视为空页
            setTimeout(() => { if (!settled) { cleanup(); resolve([]); } }, 0);
        };
        script.onerror = () => {
            if (!settled) { cleanup(); reject(new Error(`Failed to load script from ${url}.`)); }
        };
        document.head.appendChild(script);
    });
    // 并行 + 限流：拿到并发槽后立即发起，完成/失败都释放槽位（不再全局串行排队）
    return _histAcquire().then(() => fetchPromise()).finally(() => _histRelease());
}

// 2026-07-16 历史净值改用 pingzhongdata（浏览器可执行）。
// 原因：api.fund.eastmoney.com/f10/lsjz 的 Content-Type 是 application/json，浏览器 <script>
// 标签拒绝执行→JSONP 回调不触发→历史拉空（折线图空白）。而 pingzhongdata 的 Content-Type 是
// application/javascript、<script> 可执行，且一次请求即含成立以来全部历史净值(Data_netWorthTrend
// 单位净值 + Data_ACWorthTrend 累计净值)，无需分页。输出结构与原来完全一致(同 7 字段 FundDataPoint)。
function fetchHistoryViaPingzhong(code: string): Promise<FundDataPoint[]> {
    const run = () => new Promise<FundDataPoint[]>((resolve, reject) => {
        const script = document.createElement('script');
        let settled = false;
        const cleanup = () => {
            if (script.parentNode) { script.parentNode.removeChild(script); }
            try { delete (window as any).Data_netWorthTrend; } catch { (window as any).Data_netWorthTrend = undefined; }
            try { delete (window as any).Data_ACWorthTrend; } catch { (window as any).Data_ACWorthTrend = undefined; }
        };
        script.src = `https://fund.eastmoney.com/pingzhongdata/${code}.js?v=${new Date().getTime()}`;
        script.charset = 'utf-8';
        // onload 同步读取全局：JS 单线程，此刻 window.Data_* 必是本 code 的值（并发不串号）
        script.onload = () => {
            settled = true;
            const nw = (window as any).Data_netWorthTrend;
            const ac = (window as any).Data_ACWorthTrend;
            cleanup();
            if (!Array.isArray(nw)) { resolve([]); return; }
            const acMap = new Map<number, number>();
            if (Array.isArray(ac)) { for (const p of ac) { if (Array.isArray(p)) acMap.set(p[0], p[1]); } }
            const out: FundDataPoint[] = [];
            for (const it of nw) {
                const unitNAV = typeof it.y === 'number' ? it.y : parseFloat(it.y);
                if (!isFinite(unitNAV) || unitNAV === 0) continue;
                // x 是北京时间当日 0 点的 UTC 毫秒；+8h 后取 UTC 日期 = 正确的北京净值日期（不依赖运行时区）
                const d = new Date(it.x + 8 * 3600 * 1000).toISOString().slice(0, 10);
                const er = (it.equityReturn === null || it.equityReturn === undefined || it.equityReturn === '') ? '' : `${it.equityReturn}%`;
                out.push({
                    date: d,
                    unitNAV,
                    cumulativeNAV: acMap.has(it.x) ? acMap.get(it.x)! : unitNAV,
                    dailyGrowthRate: er,
                    subscriptionStatus: 'N/A',
                    redemptionStatus: 'N/A',
                    dividendDistribution: (it.unitMoney && String(it.unitMoney).trim()) ? String(it.unitMoney).trim() : 'N/A',
                });
            }
            resolve(out); // 升序（旧→新）
        };
        script.onerror = () => {
            if (!settled) { cleanup(); reject(new Error(`pingzhongdata load failed: ${code}`)); }
        };
        document.head.appendChild(script);
    });
    // 并发限流复用（每只基金 1 请求，同时最多 HISTORY_CONCURRENCY 只）
    return _histAcquire().then(() => run()).finally(() => _histRelease());
}

export async function fetchFundData(
  code: string,
  recordCount: number
): Promise<FundDataPoint[]> {
  const MAX_RETRIES = 3;
  let attempts = 0;
  let lastError: unknown = null;
  while (attempts < MAX_RETRIES) {
    try {
      const all = await fetchHistoryViaPingzhong(code); // 全历史·升序（旧→新）
      return all.slice(-recordCount); // 取最近 recordCount 条，保持旧→新（与原返回顺序一致）
    } catch (error) { attempts++; lastError = error; }
  }
  return [];
}

// --- Index Data ---
export async function fetchIndexData(): Promise<IndexData | null> {
    try {
        const EXPIRY_MS = 60 * 1000;
        const now = Date.now();
        const cache = (window as any)._sseIndexCache || null;
        if (cache && (now - cache.timestamp) < EXPIRY_MS) {
            const { first, latest } = cache.data;
            return { value: latest, change: latest - first, changePercent: first > 0 ? ((latest - first) / first) * 100 : 0 };
        }
        const ts = Date.now();
        // iscr=1 关键：获取 09:15 后的竞价数据
        const url = `https://push2delay.eastmoney.com/api/qt/stock/trends2/get?secid=1.000001&fields1=f1,f2,f3&fields2=f51,f52&ndays=1&iscr=1&_=${ts}`;
        const resp = await fetch(url, { cache: 'no-store' });
        if (!resp.ok) throw new Error('SSE index fetch failed');
        const json = await resp.json();
        const arr = (json?.data?.trends && Array.isArray(json.data.trends)) ? json.data.trends : [];
        if (!arr.length) throw new Error('SSE trends empty');
        const parseVal = (s: string): number | null => {
            if (!s) return null;
            const parts = String(s).split(',');
            if (parts.length < 2) return null;
            const v = parseFloat(parts[1]);
            return isNaN(v) ? null : v;
        };
        const first = parseVal(arr[0]);
        const latest = parseVal(arr[arr.length - 1]);
        if (first == null || latest == null) throw new Error('SSE parse error');
        (window as any)._sseIndexCache = { timestamp: now, data: { first, latest } };
        return { value: latest, change: latest - first, changePercent: first > 0 ? ((latest - first) / first) * 100 : 0 };
    } catch (error) {
        if ((window as any)._sseIndexCache) {
             const { first, latest } = (window as any)._sseIndexCache.data;
             return { value: latest, change: latest - first, changePercent: first > 0 ? ((latest - first) / first) * 100 : 0 };
        }
        return null;
    }
}

const MARKET_HISTORY_KEY = 'ginos_market_history_v1';
const MARKET_PUSH_LOG_KEY = 'ginos_market_last_push_date';

export function getLocalMarketHistory(): Record<string, MarketDataPoint[]> {
    try { return JSON.parse(localStorage.getItem(MARKET_HISTORY_KEY) || '{}'); } catch { return {}; }
}
function saveLocalMarketHistory(date: string, data: MarketDataPoint[]) {
    const history = getLocalMarketHistory();
    history[date] = data;
    const dates = Object.keys(history).sort();
    const finalHistory: any = {};
    if (dates.length > 5) {
        dates.slice(-5).forEach(d => finalHistory[d] = history[d]);
    } else {
        Object.assign(finalHistory, history);
    }
    localStorage.setItem(MARKET_HISTORY_KEY, JSON.stringify(finalHistory));
    return finalHistory;
}

export async function fetchTotalTurnover(): Promise<TurnoverResult | null> {
    try {
        const now = Date.now();
        const cache = (window as any)._sseTurnoverCache || null;
        if (cache && (now - cache.timestamp) < 60000) return cache.data;

        const fetchTrends = async (secid: string, fields: string) => {
            // iscr=1 关键：确保包含 09:15 竞价数据
            const url = `https://push2delay.eastmoney.com/api/qt/stock/trends2/get?secid=${secid}&fields1=f1&fields2=${fields}&ndays=1&iscr=1&_=${now}`;
            const res = await fetch(url, { cache: 'no-store' });
            return res.json();
        };

        const [shData, szData] = await Promise.all([
            fetchTrends('1.000001', 'f51,f52,f57'), 
            fetchTrends('0.399001', 'f51,f52,f57')
        ]);

        const parseTrends = (data: any, isSH: boolean) => {
            const trends = data?.data?.trends;
            if (!Array.isArray(trends)) return [];
            return trends.map((item: string) => {
                const parts = item.split(',');
                if (parts.length < 2) return null;
                const [dt, priceStr] = parts;
                const turnoverStr = parts[2] || "0";
                const [d, t] = dt.split(' ');
                const ind = parseFloat(priceStr);
                const val = parseFloat(turnoverStr);
                if (!d || !t || isNaN(ind)) return null;
                return { d, t, val, ind };
            }).filter((x): x is any => x !== null);
        };

        const shPoints = parseTrends(shData, true);
        const szPoints = parseTrends(szData, false);
        if (shPoints.length === 0) return null;

        const combinedPoints: MarketDataPoint[] = [];
        const szMap = new Map(szPoints.map((p: any) => [p.t, p.val]));
        const todayDate = shPoints[0].d;

        for (const shP of shPoints) {
            const szVal = szMap.get(shP.t) || 0;
            // 9:15 - 9:30: 强制成交额补 0，确保曲线起点正确
            const totalTurnover = shP.t < "09:30" ? 0 : (shP.val + szVal);
            combinedPoints.push({ t: shP.t, val: totalTurnover, ind: shP.ind });
        }

        const totalToday = combinedPoints.reduce((acc, p) => acc + p.val, 0);
        const latestTime = combinedPoints[combinedPoints.length - 1].t;
        
        // 15:00 后且数据量充足（包含竞价段）保存到本地
        if (latestTime >= "15:00" && combinedPoints.length > 200) {
            const finalHistory = saveLocalMarketHistory(todayDate, combinedPoints);
            
            // --- 自动推送到 Gist 逻辑 ---
            const token = localStorage.getItem('GITHUB_TOKEN');
            const lastPushDate = localStorage.getItem(MARKET_PUSH_LOG_KEY);
            if (token && lastPushDate !== todayDate) {
                console.log(`[Turnover] Closing time reached. Syncing market history to Gist...`);
                updateGistFiles(token, {
                    [MARKET_HISTORY_FILENAME]: {
                        content: JSON.stringify(finalHistory, null, 2)
                    }
                }).then(() => {
                    console.log(`[Turnover] Gist sync successful.`);
                    localStorage.setItem(MARKET_PUSH_LOG_KEY, todayDate);
                }).catch(e => {
                    console.error(`[Turnover] Gist sync failed:`, e);
                });
            }
        }

        const history = getLocalMarketHistory();
        const historyDates = Object.keys(history).filter(d => d !== todayDate).sort();
        const yesterdayDate = historyDates[historyDates.length - 1]; 
        let yesterdaySum = 0;
        if (yesterdayDate) {
            yesterdaySum = history[yesterdayDate].reduce((acc, p) => p.t <= latestTime ? acc + p.val : acc, 0);
        }

        const toTrillion = (val: number) => (val / 1000000000000).toFixed(2);
        let display = `${toTrillion(totalToday)}`;
        if (yesterdaySum > 0) {
             const diff = totalToday - yesterdaySum;
             display += ` (${diff >= 0 ? '+' : ''}${toTrillion(diff)})`;
        }

        const turnoverResult: TurnoverResult = { display, points: combinedPoints };
        (window as any)._sseTurnoverCache = { timestamp: now, data: turnoverResult };
        return turnoverResult;
    } catch (error) {
        if ((window as any)._sseTurnoverCache) return (window as any)._sseTurnoverCache.data;
        return null;
    }
}