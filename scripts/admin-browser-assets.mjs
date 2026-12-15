import { transform } from 'esbuild';

const vendorPdf = /^admin\/(?:label-pdf(?:js|-worker)|jbig2_nowasm_fallback|openjpeg_nowasm_fallback)\.js$/;
const cache = new Map();

export const isAdminBrowserAsset = path => /^(?:admin|shared)\/.+\.(?:js|css)$/.test(path);

export async function minifiedAdminAssets(assets) {
  const minified = await Promise.all([...assets].filter(([path]) => isAdminBrowserAsset(path) && !vendorPdf.test(path))
    .map(async ([path, source]) => {
      const loader = path.endsWith('.js') ? 'js' : 'css';
      const key = loader + '\0' + source;
      if (!cache.has(key)) {
        cache.set(key, transform(source, { loader, minify: true, charset: 'utf8', legalComments: 'inline', target: 'es2022' }));
      }
      const { code } = await cache.get(key);
      return [path, code];
    }));
  return new Map([...assets, ...minified]);
}
