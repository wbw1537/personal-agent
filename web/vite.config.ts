import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// web_core 0.17.0 assigns these styles as attributes. Set the same CSS properties
// through Lit refs so the basic catalog works with the Console's strict style-src.
function a2uiCatalogStyles(): Plugin {
  const replacements: Record<string, readonly [string, string][]> = {
    Text: [
      ["const flexStyle = typeof props.weight === 'number' ? `flex: ${props.weight};` : nothing;",
        "const flexWeight = typeof props.weight === 'number' ? String(props.weight) : '';"],
      ['style=${flexStyle}', '${cspRef(element => { if (element) element.style.flex = flexWeight; })}'],
    ],
    List: [
      ['const listInlineStyle = alignItems ? styleMap({ alignItems }) : nothing;',
        "const setAlignment = element => { if (element) element.style.alignItems = alignItems ?? ''; };"],
      ['style=${listInlineStyle}', '${cspRef(setAlignment)}'],
    ],
    Image: [
      ['style=${styleMap({ objectFit: fit })}', '${cspRef(element => { if (element) element.style.objectFit = fit; })}'],
    ],
  };
  return {
    name: 'a2ui-catalog-styles',
    apply: 'build',
    transform(source, id) {
      const match = /\/node_modules\/@a2ui\/web_core\/src\/universal\/basic_catalog\/components\/(Text|List|Image)\.js$/.exec(id);
      if (!match) return;
      let code = source;
      for (const [binding, replacement] of replacements[match[1]]) {
        if (!code.includes(binding)) this.error(`A2UI ${match[1]} style binding changed. Check strict CSP compatibility.`);
        code = code.replaceAll(binding, replacement);
      }
      return { code: "import { ref as cspRef } from 'lit/directives/ref.js';\n" + code, map: null };
    },
  };
}

export default defineConfig({
  plugins: [react(), a2uiCatalogStyles()],
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
  },
});
