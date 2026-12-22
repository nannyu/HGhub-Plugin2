export const meta = {
  id: 'javranking.source',
  name: 'JavRanking',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  mature: true,
  homepage: 'https://javranking.cc/zh-hans/',
  linkDomains: ['javranking.cc'],
  description: '浏览周榜、月榜、历年榜单及作品评论。搜索首页七个分区和 JavDB、JavLibrary Top 250。应用内播放原站预告，正片资源在作品页查看。',
};

const sections = {
  'weekly-hot': '本周热门', discovery: '精选推荐', '4k': '4K 专区',
  'dmm-monthly': 'DMM 月榜', 'javlibrary-monthly': 'JavLibrary 月榜',
  ltx: 'LTX 专区', western: '欧美专区',
};
const top = ['javdb-top250', 'javlibrary-top250'];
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
        if (key === 'rankings') return page(await ranking(params.filters?.board?.[0] || top[0], ctx), params, card);
        if (!Object.hasOwn(sections, key)) throw new hg.PluginError('INVALID_ARGUMENT', '未知分类');
        return page(pool(await read('', ctx), key), params, card);
      },
    },
    search: {
      async search(params, ctx) {
        const query = normalize(params.query);
        const [html, ...boards] = await Promise.all([read('', ctx), ...top.map(slug => ranking(slug, ctx))]);
        const result = new Map();
        for (const group of [...Object.keys(sections).map(key => pool(html, key)), ...boards]) {
          for (const row of group) {
            if (normalize([row.code, row.title, ...names(row.actorLinks)].join(' ')).includes(query)) {
              result.set(row.videoId, row);
            }
          }
        }
        return page([...result.values()], params, card);
      },
    },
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
        return {
          id, type: 'movie', title: [data.alternateName, data.name].filter(Boolean).join(' '),
          cover: data.image || undefined, year: Number(data.datePublished?.slice(0, 4)) || undefined,
          score: rating?.bestRating > 0 && Number.isFinite(rating.ratingValue)
            ? Math.round(100 * rating.ratingValue / rating.bestRating) / 10 : undefined,
          description: [data.datePublished, data.productionCompany?.name, actors.join('、'),
            hasPreview ? '站内播放预告，完整资源请查看原站。' : '此作品没有预告，请查看原站。'].filter(Boolean).join('\n'),
          people: [...actors.map(name => ({ name, role: '演员' })), ...directors.map(name => ({ name, role: '导演' }))],
          playlists,
        };
      },
      async resolvePlayback({ mediaId, episodeId, reason }, ctx) {
        if (episodeId === 'page') return { streams: [{ kind: 'external', url: meta.homepage + videoPath(mediaId),
          label: 'JavRanking 作品页', external: { app: '浏览器' } }] };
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
