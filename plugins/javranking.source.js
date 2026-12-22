export const meta = {
  id: 'javranking.source',
  name: 'JavRanking',
  version: '1.1.0',
  protocol: 1,
  kind: 'source',
  mature: true,
  timeouts: { read: 30, playback: 35 },
  homepage: 'https://javranking.cc/zh-hans/',
  linkDomains: ['javranking.cc'],
  description: '全库搜索番号、标题与演员，浏览榜单和评论。按作品番号从 321AV 匹配正片 HLS，未收录时保留预告及原站入口。',
};

const sections = {
  'weekly-hot': '本周热门', discovery: '精选推荐', '4k': '4K 专区',
  'dmm-monthly': 'DMM 月榜', 'javlibrary-monthly': 'JavLibrary 月榜',
  ltx: 'LTX 专区', western: '欧美专区',
};
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\s._-]+/g, '');
const names = entries => (Array.isArray(entries) ? entries : []).map(person => person?.name).filter(Boolean);

function card(row) {
  const year = Number(row.releaseDate?.slice(0, 4));
  return {
    id: String(row.videoId), type: 'movie', title: [row.code, row.title].filter(Boolean).join(' '),
    cover: row.coverUrl?.startsWith('https://') ? row.coverUrl : undefined,
    year: Number.isInteger(year) && year > 0 ? year : undefined,
    description: names(row.actorLinks).join('、'),
    badge: row.rank > 0 ? '#' + row.rank : undefined,
    tags: [row.hasSub && '字幕', row.has4k && '4K', row.hasLtx && 'LTX'].filter(Boolean),
  };
}

export default function (hg) {
  const changed = () => new hg.PluginError('UPSTREAM_CHANGED', 'JavRanking 页面数据格式已变化');
  async function read(path, ctx, refresh = false) {
    const response = await hg.http.fetch({
      url: meta.homepage + path, signal: ctx.signal, credentials: 'omit',
      cache: refresh ? undefined : { ttlSec: 600 },
    });
    if (response.status === 404) throw new hg.PluginError('NOT_FOUND', '未找到榜单或作品');
    if (response.status === 429) throw new hg.PluginError('RATE_LIMITED', '访问频繁，请稍后重试');
    if (!response.ok) throw new hg.PluginError('UPSTREAM_ERROR', 'JavRanking HTTP ' + response.status);
    return response.data;
  }

  function parse(block) {
    if (!block) throw changed();
    try {
      return JSON.parse(block);
    } catch (error) {
      if (error instanceof SyntaxError) throw changed();
      throw error;
    }
  }

  function rows(block) {
    const data = parse(block);
    if (!Array.isArray(data)) throw changed();
    const valid = data.filter(row => Number.isSafeInteger(row?.videoId) && row.videoId > 0 && row.code);
    if (data.length && !valid.length) throw changed();
    return valid;
  }

  function pool(html, key) {
    return rows(new RegExp('<script type="application/json" id="' + key + '-pool">([\\s\\S]*?)</script>').exec(html)?.[1]);
  }

  async function ranking(slug, ctx) {
    if (!/^[a-z0-9-]+$/.test(slug)) throw new hg.PluginError('INVALID_ARGUMENT', '榜单地址无效');
    const html = await read('rankings/' + slug + '/', ctx);
    return rows(/<script type="application\/json" data-films-json>([\s\S]*?)<\/script>/.exec(html)?.[1]);
  }

  function page(data, { cursor = '0', limit = 24 }, project) {
    const start = Number(cursor);
    if (!Number.isSafeInteger(start) || start < 0) throw new hg.PluginError('INVALID_ARGUMENT', '分页位置无效');
    const end = start + limit;
    return { items: data.slice(start, end).map(project), next: end < data.length ? String(end) : null, total: data.length };
  }

  function videoPath(id) {
    if (!/^[1-9]\d{0,14}$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品编号无效');
    return 'videos/' + id + '/';
  }

  async function movie(id, ctx, refresh) {
    const html = await read(videoPath(id), ctx, refresh);
    const data = parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1]);
    if (data['@type'] !== 'Movie' || !data.name || data.url !== meta.homepage + videoPath(id)) throw changed();
    return data;
  }

  function preview(data) {
    const url = data.video?.contentUrl;
    return typeof url === 'string' && /^https:\/\/static\.javranking\.cc\/video\/preview\/[^?#]+\.mp4(?:\?.*)?$/.test(url)
      ? url : undefined;
  }

  const indexRoot = 'https://raw.githubusercontent.com/nannyu/HGhub-Plugin2/main/catalog/javranking/';
  const shards = new Map();

  async function fetchIndex(file, ctx) {
    const res = await hg.http.fetch({
      url: indexRoot + file, credentials: 'omit', signal: ctx.signal,
      maxBytes: 3 * 1024 * 1024, timeoutMs: 12000,
      cache: { ttlSec: file === 'index.json' ? 300 : 86400 },
    });
    if (!res.ok) throw new hg.PluginError('UPSTREAM_ERROR', '搜索索引读取失败 HTTP ' + res.status);
    return res.data;
  }

  async function searchLibrary({ query, cursor, limit = 24 }, ctx) {
    const term = normalize(query);
    if (!term) return { items: [], next: null, total: 0 };
    const { parts, count } = parse(await fetchIndex('index.json', ctx));
    if (!Array.isArray(parts) || !parts.length || parts.length > 32 ||
        !parts.every(p => Array.isArray(p) && /^[a-f0-9]{24}$/.test(p[0]) && Number.isInteger(p[1]) && p[1] > 0) ||
        parts.reduce((n, p) => n + p[1], 0) !== count) throw changed();
    for (const key of shards.keys()) if (!parts.some(p => p[0] === key)) shards.delete(key);
    const hits = [];
    const initials = [...new Set([term[0], term[0].toUpperCase()])];
    let exact;
    // Limit concurrent transfers and retain compact text instead of 76k JS objects.
    for (let n = 0; n < parts.length; n += 2) {
      const batch = parts.slice(n, n + 2);
      const blocks = await Promise.all(batch.map(([key]) => shards.get(key) ?? fetchIndex(key + '.tsv', ctx)));
      for (const [i, block] of blocks.entries()) {
        const [key, size] = batch[i];
        if (!shards.has(key)) {
          if (!block.endsWith('\n') || block.split('\n').length !== size + 1 ||
              hg.codec.hexEncode(hg.crypto.digest('sha256', block)).slice(0, 24) !== key) throw changed();
          shards.set(key, block);
        }
        // Skip non-matching lines before splitting fields or normalizing Unicode.
        let offset = 0;
        while (offset < block.length) {
          const end = block.indexOf('\n', offset);
          const line = block.slice(offset, end);
          offset = end + 1;
          if (!line.includes(initials[0]) && (!initials[1] || !line.includes(initials[1]))) continue;
          const fields = line.split('\t');
          if (fields.length !== 6) throw changed();
          const number = normalize(fields[1]);
          if (number === term && !exact) exact = line;
          else if (number.includes(term) || normalize(fields[2]).includes(term) || normalize(fields[3]).includes(term)) hits.push(line);
        }
        if (n + i + 1 < parts.length) await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    if (exact) hits.unshift(exact);
    return page(hits, { cursor, limit }, line => {
      const [id, code, title, actors, image, year] = line.split('\t');
      return {
        id, title: code + ' ' + title, type: 'movie', description: actors, year: Number(year) || undefined,
        cover: image === '*' ? 'https://static.javranking.cc/video/cover/' + id + '.webp' : image || undefined,
      };
    });
  }

  const canMatch = data => typeof data.alternateName === 'string' && /^[a-z0-9][a-z0-9._-]{1,79}$/i.test(data.alternateName);
  const referer = { Referer: 'https://321av.art/' };

  async function manifest(url, ctx) {
    const res = await hg.http.fetch({ url, headers: referer, credentials: 'omit', signal: ctx.signal, timeoutMs: 4000 });
    return res.ok && res.data.startsWith('#EXTM3U') ? res.data : '';
  }

  async function feature(data, ctx) {
    if (!canMatch(data)) throw new hg.PluginError('NOT_FOUND', '作品没有可用番号');
    const code = data.alternateName.toLowerCase();
    const res = await hg.http.fetch({
      url: 'https://321av.art/private-getvideo/' + encodeURIComponent(code),
      headers: referer, credentials: 'omit', signal: ctx.signal, timeoutMs: 8000,
    });
    const locked = () => new hg.PluginError('CONTENT_LOCKED', '未找到匹配的正片，可选择预告或原站');
    if ([403, 404].includes(res.status)) throw locked();
    if (!res.ok) throw new hg.PluginError('UPSTREAM_ERROR', '正片来源 HTTP ' + res.status);
    const { playlist } = parse(res.data);
    if (!Array.isArray(playlist)) throw changed();
    const urls = [...new Set(playlist.map(p => p?.url).filter(url =>
      typeof url === 'string' && /^https:\/\/[^?#]+\.m3u8(?:\?.*)?$/i.test(url)))];
    const score = url => url.includes('/missav-' + code + '/') ? 2 : url.includes('/' + code + '/') ? 1 : 0;
    urls.sort((a, b) => score(b) - score(a));
    const minutes = /^PT(\d+)M$/.exec(data.duration)?.[1];
    let failure;
    for (const url of urls.slice(0, 4)) {
      try {
        let body = await manifest(url, ctx);
        let mediaUrl = url;
        if (body.includes('#EXT-X-STREAM-INF:')) {
          const variant = body.split(/\r?\n/).find(line => line && !line.startsWith('#'));
          if (!variant) continue;
          mediaUrl = new URL(variant, url).href;
          if (!mediaUrl.startsWith('https://')) continue;
          body = await manifest(mediaUrl, ctx);
        }
        if (!body.includes('#EXT-X-ENDLIST')) continue;
        let seconds = 0;
        for (const match of body.matchAll(/^#EXTINF:([\d.]+)/gm)) seconds += Number(match[1]);
        if (!Number.isFinite(seconds) || seconds < 300 || (minutes && Math.abs(seconds - minutes * 60) > minutes * 12)) continue;
        return { streams: [{ kind: 'media', format: 'hls', url: mediaUrl, headers: referer, label: '正片 · 321AV' }],
          durationSec: seconds };
      } catch (error) {
        if (!['NETWORK', 'TIMEOUT', 'UPSTREAM_ERROR'].includes(error.code)) throw error;
        failure = error;
      }
    }
    throw failure || locked();
  }

  return {
    catalog: {
      getCategories() {
        return [
          ...Object.entries(sections).map(([id, label]) => ({ id, label })),
          { id: 'rankings', label: '全部榜单' },
        ];
      },
      async getFilters({ categoryId }, ctx) {
        if (categoryId !== 'rankings') return {};
        const html = await read('rankings/', ctx);
        const options = Array.from(html.matchAll(/href="\/zh-hans\/rankings\/([a-z0-9-]+)\/" aria-label="查看榜单: ([^"]+)"/g),
          match => ({ id: match[1], label: match[2] }));
        if (!options.length) throw changed();
        return { filters: [{ id: 'board', label: '榜单', options }] };
      },
      async list(params, ctx) {
        const key = params.categoryId;
        if (key === 'rankings') return page(await ranking(params.filters?.board?.[0] || 'javdb-top250', ctx), params, card);
        if (!Object.hasOwn(sections, key)) throw new hg.PluginError('INVALID_ARGUMENT', '未知分类');
        return page(pool(await read('', ctx), key), params, card);
      },
    },
    search: { search: searchLibrary },
    media: {
      matchUrl({ url }) {
        const match = /^https:\/\/javranking\.cc\/(?:zh-hans|en)\/videos\/([1-9]\d{0,14})\/?(?:[?#].*)?$/.exec(url);
        return match ? { mediaId: match[1] } : null;
      },
      async getDetail({ id }, ctx) {
        const data = await movie(id, ctx);
        const actors = names(data.actor);
        const directors = names(data.director);
        const rating = data.aggregateRating;
        const hasPreview = Boolean(preview(data));
        const playlists = [{ id: 'site', label: '原站', kind: 'other',
          episodes: [{ id: 'page', index: 1, label: '打开作品页' }] }];
        if (hasPreview) playlists.unshift({ id: 'preview', label: '预告片', kind: 'extra',
          episodes: [{ id: 'trailer', index: 1, label: '播放预告' }] });
        const matched = canMatch(data);
        if (matched) playlists.unshift({ id: 'main', label: '正片 · 321AV', kind: 'main',
          episodes: [{ id: 'feature', index: 1, label: '匹配正片' }] });
        return {
          id, type: 'movie', title: [data.alternateName, data.name].filter(Boolean).join(' '),
          cover: data.image || undefined, year: Number(data.datePublished?.slice(0, 4)) || undefined,
          score: rating?.bestRating > 0 && Number.isFinite(rating.ratingValue)
            ? Math.round(100 * rating.ratingValue / rating.bestRating) / 10 : undefined,
          description: [data.datePublished, data.productionCompany?.name, actors.join('、'),
            matched ? '正片按番号在 321AV 匹配，收录情况以实际取流为准。' : '暂无可匹配的番号。'].filter(Boolean).join('\n'),
          people: [...actors.map(name => ({ name, role: '演员' })), ...directors.map(name => ({ name, role: '导演' }))],
          playlists,
        };
      },
      async resolvePlayback({ mediaId, episodeId, reason }, ctx) {
        if (episodeId === 'page') return { streams: [{ kind: 'external', url: meta.homepage + videoPath(mediaId),
          label: 'JavRanking 作品页', external: { app: '浏览器' } }] };
        if (episodeId === 'feature') return feature(await movie(mediaId, ctx, reason === 'refresh'), ctx);
        if (episodeId !== 'trailer') throw new hg.PluginError('NOT_FOUND', '未知播放入口');
        const url = preview(await movie(mediaId, ctx, reason === 'refresh'));
        if (!url) throw new hg.PluginError('CONTENT_LOCKED', '当前作品未提供预告');
        return { streams: [{ kind: 'media', format: 'progressive', label: '预告片', url }] };
      },
    },
    comments: {
      async list(params, ctx) {
        if (params.target.kind !== 'media') throw new hg.PluginError('UNSUPPORTED', '仅支持作品评论');
        const html = await read(videoPath(params.target.mediaId), ctx);
        const block = /<script type="application\/json" id="static-reviews-json">([\s\S]*?)<\/script>/.exec(html);
        const reviews = block ? parse(block[1]) : [];
        if (!Array.isArray(reviews)) throw changed();
        return page(reviews.filter(row => row?.reviewId && row.content && row.author), params, row => ({
          id: String(row.reviewId), author: { name: row.author }, text: row.content,
          likes: row.likeCount, createdAt: Date.parse(row.date) || undefined,
        }));
      },
    },
  };
}
