export const meta = {
  id: 'ltxlib.source',
  name: 'Jasna-LTX 资源库',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  mature: true,
  homepage: 'https://ltxlib.dpdns.org/',
  linkDomains: ['ltxlib.dpdns.org'],
  description: '浏览、搜索公开首页作品，图文页可查看截图。完整检索和资源链接请在浏览器打开原站，不提供站内播放。',
};

const codePattern = /^[A-Z0-9][A-Z0-9_-]{0,127}$/;
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\s_-]+/g, '');
const escapeHtml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');

function https(value) {
  if (typeof value !== 'string' || !value.startsWith('https://')) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url.href;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
}

function toItem(row, genres) {
  const actors = Array.isArray(row.actors) ? row.actors.filter(a => typeof a === 'string' && a) : [];
  const tags = (Array.isArray(row.genres) ? row.genres : [])
    .map(key => genres[key]?.[0]).filter(label => typeof label === 'string' && label).slice(0, 20);
  const year = Number(row.date?.slice(0, 4));
  const size = row.size > 0 ? (row.size / 1073741824).toFixed(2) + ' GiB' : '';
  return {
    id: row.code,
    title: [row.code, row.title_zh || row.title].filter(Boolean).join(' '),
    type: 'movie',
    cover: https(row.cover),
    badge: '外部资源',
    year: Number.isInteger(year) && year > 0 ? year : undefined,
    tags,
    description: [row.date, row.maker, actors.join('、'), size, row.title_zh && row.title,
      '在原站搜索 ' + row.code + ' 查看资源链接。'].filter(Boolean).join('\n'),
    people: actors.map(name => ({ name, role: '演员' })),
    shot: https(row.shot),
    subtitlePage: https(row.subtitle),
    sourcePage: https(row.url),
  };
}

export default function (hg) {
  async function catalogue(ctx) {
    const response = await hg.http.fetch({
      url: meta.homepage, credentials: 'omit', signal: ctx.signal,
      cache: { ttlSec: 300, staleIfErrorSec: 1800 },
    });
    if (response.status === 429) throw new hg.PluginError('RATE_LIMITED', '请稍后再访问资源库');
    if (!response.ok) throw new hg.PluginError('UPSTREAM_ERROR', '资源库访问失败 HTTP ' + response.status);
    const block = /<script\b[^>]*\bid=["']__LTX_INIT__["'][^>]*>([\s\S]*?)<\/script>/i.exec(response.data);
    let page;
    try {
      page = block && JSON.parse(block[1])?.firstPage;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (!Array.isArray(page?.items)) throw new hg.PluginError('UPSTREAM_CHANGED', '找不到资源库公开目录');
    const items = page.items.filter(row => typeof row?.code === 'string' && codePattern.test(row.code))
      .map(row => toItem(row, page.genres || {}));
    if (page.items.length && !items.length) throw new hg.PluginError('UPSTREAM_CHANGED', '作品编号格式已变化');
    return items;
  }

  async function find(id, ctx) {
    const item = (await catalogue(ctx)).find(row => row.id === id);
    if (!item) throw new hg.PluginError('NOT_FOUND', '作品不在当前公开首页，请在原站搜索番号');
    return item;
  }

  function page(items, { cursor = '0', limit = 24 }, project) {
    const start = Number(cursor);
    if (!Number.isSafeInteger(start) || start < 0) throw new hg.PluginError('INVALID_ARGUMENT', '分页位置无效');
    const end = start + limit;
    return { items: items.slice(start, end).map(project), total: items.length, next: end < items.length ? String(end) : null };
  }

  function card({ id, title, cover, year, type, tags, badge, description }) {
    return { id, title, cover, year, type, tags, badge, description };
  }

  function article({ id, title, cover, tags, description }) {
    return { id, title, cover, tags, summary: description, mediaId: id };
  }

  return {
    catalog: {
      getCategories() {
        return [{ id: 'public', label: '公开首页' }, { id: 'sub', label: '附字幕链接' }];
      },
      async list(params, ctx) {
        const items = await catalogue(ctx);
        return page(params.categoryId === 'sub' ? items.filter(item => item.subtitlePage) : items, params, card);
      },
    },
    search: {
      async search(params, ctx) {
        const query = normalize(params.query);
        const items = (await catalogue(ctx)).filter(item =>
          normalize([item.title, item.description, ...item.tags].join(' ')).includes(query));
        return page(items, params, card);
      },
    },
    articles: {
      async list(params, ctx) {
        return page(await catalogue(ctx), params, article);
      },
      async getDetail({ id }, ctx) {
        const item = await find(id, ctx);
        const links = [[meta.homepage, '打开资源库'], [item.sourcePage, '作品资料'], [item.subtitlePage, '字幕页']];
        const contentHtml = item.description.split('\n').map(line => '<p>' + escapeHtml(line) + '</p>').join('')
          + links.filter(([url]) => url).map(([url, label]) => '<p><a href="' + escapeHtml(url) + '">' + label + '</a></p>').join('')
          + (item.shot ? '<img src="' + escapeHtml(item.shot) + '" alt="作品截图">' : '');
        return { ...article(item), contentHtml };
      },
    },
    media: {
      matchUrl({ url }) {
        const match = /^https:\/\/ltxlib\.dpdns\.org\/movie\/([a-z0-9_-]{1,128})\/?(?:[?#].*)?$/i.exec(url);
        return match ? { mediaId: match[1].toUpperCase() } : null;
      },
      async getDetail({ id }, ctx) {
        const item = await find(id, ctx);
        return { ...card(item), people: item.people,
          playlists: [{ id: 'site', label: '原站', episodes: [{ id, index: 1, label: '打开资源库首页' }] }] };
      },
      resolvePlayback({ mediaId, episodeId }) {
        if (!codePattern.test(mediaId) || episodeId !== mediaId) throw new hg.PluginError('NOT_FOUND', '作品编号无效');
        // Direct movie URLs can return 403 before the site's browser verification.
        return { streams: [{ kind: 'external', url: meta.homepage + '#:~:text=' + mediaId,
          label: '在资源库搜索 ' + mediaId, external: { app: '浏览器' } }] };
      },
    },
  };
}
