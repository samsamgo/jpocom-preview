// 제이포콤 네이버 블로그 최근 글 → blog.json + 썸네일(blog/<글번호>.webp) 만들기.
// 12-09 겨울님 「메인 페이지 아래 부분에 최신 블로그 글들 있어야해」 → 눈 반려 고침: 사진 붙이고, 빌드 없이도 새 글 반영.
// 쓰는 곳 두 군데(같은 파일):
//   1) 사이트 빌드 전(package.json prebuild): node scripts/blog-sync.mjs            → public/blog.json·public/blog/
//   2) 미리보기 저장소 GitHub Actions 하루 2번: node .github/blog-sync/blog-sync.mjs --out .  → 저장소 뿌리 blog.json·blog/
// 규칙: 네이버 그림 서버는 Referer 가 붙으면 403 이라 Referer 없이 받아 우리 쪽에 저장한다(12-09 확인: ?type=w2 = 743px 200, Referer 붙이면 403).
//       못 받았거나 작은(흐릴) 그림은 그 글만 사진 없이 둔다 — 대체 그림·AI 생성 금지.
//       RSS 를 못 읽으면 있던 blog.json 을 그대로 두고 0 으로 끝낸다(빌드·Actions 를 깨지 않게).
import { mkdir, readFile, writeFile, readdir, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';

const RSS = 'https://rss.blog.naver.com/jpocom02.xml';
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const OUT = opt('--out', 'public');
const LIMIT = Number(opt('--limit', '6'));
const IMG_W = 640;       // 저장 폭
const MIN_SRC_W = 600;   // 원본이 이보다 작으면 늘려야 해서 흐림 → 사진 빼기
const UA = { 'User-Agent': 'Mozilla/5.0 (jpocom blog-sync)' }; // Referer 는 일부러 안 붙임

const cdata = (s, tag) => {
  const m = s.match(new RegExp(`<${tag}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`));
  return m ? m[1].trim() : '';
};
const decode = s => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
// 날짜는 한국 시각으로(Actions 는 UTC 에서 돈다)
const kstDate = ms => { const d = new Date(ms + 9 * 3600e3); return `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${String(d.getUTCDate()).padStart(2, '0')}`; };
const log = (...a) => console.log('[blog-sync]', ...a);

async function readOld(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}
async function exists(p) { try { await stat(p); return true; } catch { return false; } }

async function thumb(src, id, dir, sharp) {
  const file = join(dir, `${id}.webp`);
  if (await exists(file)) return `blog/${id}.webp`; // 이미 받은 글은 다시 안 받음
  if (!src || !sharp) return '';
  const url = src.replace(/\?type=[^&]*$/, '') + '?type=w2'; // s3(365px 정사각) 대신 큰 판
  try {
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
    if (!res.ok) { log('사진 못 받음', id, res.status); return ''; }
    const buf = Buffer.from(await res.arrayBuffer());
    const meta = await sharp(buf).metadata();
    if (!meta.width || meta.width < MIN_SRC_W) { log('사진 작아서 뺌', id, meta.width); return ''; }
    await sharp(buf).resize({ width: IMG_W, withoutEnlargement: true }).webp({ quality: 74 }).toFile(file);
    return `blog/${id}.webp`;
  } catch (e) {
    log('사진 실패', id, String(e).slice(0, 80));
    return '';
  }
}

async function main() {
  const jsonFile = join(OUT, 'blog.json');
  const imgDir = join(OUT, 'blog');
  const old = await readOld(jsonFile);

  let xml = '';
  try {
    const res = await fetch(RSS, { headers: UA, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`RSS ${res.status}`);
    xml = await res.text();
  } catch (e) {
    log('RSS 못 읽음 — 있던 blog.json 그대로', String(e).slice(0, 80));
    return;
  }

  let sharp = null;
  try { sharp = (await import('sharp')).default; } catch { log('sharp 없음 — 사진 없이 글만'); }
  await mkdir(imgDir, { recursive: true });

  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => m[1]).slice(0, LIMIT);
  const posts = [];
  for (const it of items) {
    const url = cdata(it, 'guid') || cdata(it, 'link').split('?')[0];
    const title = decode(cdata(it, 'title'));
    const id = (url.match(/(\d{6,})\/?$/) || [])[1];
    if (!title || !url || !id) continue;
    const ts = Date.parse(cdata(it, 'pubDate'));
    const src = (cdata(it, 'description').match(/<img[^>]*src=["']([^"']+)/) || [])[1] || '';
    posts.push({
      id, title, url,
      ts: isNaN(ts) ? 0 : ts,
      date: isNaN(ts) ? '' : kstDate(ts),
      cat: decode(cdata(it, 'category')),
      img: await thumb(decode(src), id, imgDir, sharp),
    });
  }
  if (!posts.length) { log('글 0편 — 있던 blog.json 그대로'); return; }

  // 목록에서 빠진 글의 사진은 지운다(저장소가 계속 불어나지 않게)
  const keep = new Set(posts.map(p => `${p.id}.webp`));
  for (const f of await readdir(imgDir)) if (f.endsWith('.webp') && !keep.has(f)) await unlink(join(imgDir, f));

  const same = old && JSON.stringify(old.posts) === JSON.stringify(posts);
  if (same) { log(`바뀐 것 없음 (${posts.length}편, 최신 ${posts[0].date})`); return; }
  // checked 는 「바뀐 때」만 적는다 — 매번 바뀌면 Actions 가 하루 2번 빈 커밋을 만든다
  await writeFile(jsonFile, JSON.stringify({ src: RSS, checked: new Date().toISOString(), posts }, null, 1) + '\n', 'utf8');
  log(`blog.json ${posts.length}편 · 사진 ${posts.filter(p => p.img).length} · 최신 ${posts[0].date} ${posts[0].title}`);
}

main().catch(e => { log('예상 못 한 오류 — 빌드는 계속', String(e).slice(0, 120)); });
