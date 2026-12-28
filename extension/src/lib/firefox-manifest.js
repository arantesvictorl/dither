// Derivação do manifest do Firefox a partir do manifest.json (que segue sendo o
// do Chrome, intocado): mesmas permissões menos as que o Firefox não conhece,
// background como event page (tem DOM, é onde o motor roda) e os metadados
// Gecko exigidos pelo Firefox e pelo AMO.

export const FIREFOX_ADDON_ID = "dither@arantesvictorl";
// world MAIN nos content_scripts pede 128+; data_collection_permissions, 140+.
export const FIREFOX_MIN_VERSION = "140.0";

const CHROME_ONLY_PERMISSIONS = new Set(["tabCapture", "offscreen"]);

export function firefoxManifest(manifest) {
  const out = structuredClone(manifest);
  out.permissions = (manifest.permissions || []).filter((p) => !CHROME_ONLY_PERMISSIONS.has(p));
  out.background = { page: "background.html" };
  out.browser_specific_settings = {
    gecko: {
      id: FIREFOX_ADDON_ID,
      strict_min_version: FIREFOX_MIN_VERSION,
      // AMO exige a declaração desde 2025; tudo roda e fica local — nada é coletado.
      data_collection_permissions: { required: ["none"] },
    },
  };
  return out;
}
