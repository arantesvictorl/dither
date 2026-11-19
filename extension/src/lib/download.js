// Download de um Blob com a limpeza que o chrome.downloads não faz sozinho: o
// object URL segura o blob inteiro na memória da página até ser revogado — num
// viewer que fica aberto por horas, cada download de áudio sem revoke é uma
// cópia da reunião presa na memória. Revoga quando o download termina (ou falha).
//
// Devolve uma Promise que resolve quando o arquivo terminou de ser escrito e
// rejeita se o navegador interrompeu — é o que o salvamento automático usa pra
// saber se de fato salvou. Quem só quer disparar (o botão do viewer) ignora.

// `replace`: sobrescreve o arquivo de mesmo nome em vez de criar "nome (1)" — é
// o que um re-salvamento da MESMA sessão quer (transcrição refeita).
export function downloadBlob(blob, filename, { replace = false } = {}) {
  const url = URL.createObjectURL(blob);
  return chrome.downloads
    .download({ url, filename, saveAs: false, conflictAction: replace ? "overwrite" : "uniquify" })
    .then(
      (downloadId) =>
        new Promise((resolve, reject) => {
          const listener = (delta) => {
            if (delta.id !== downloadId || !delta.state) return;
            const state = delta.state.current;
            if (state !== "complete" && state !== "interrupted") return;
            chrome.downloads.onChanged.removeListener(listener);
            URL.revokeObjectURL(url);
            if (state === "complete") resolve(downloadId);
            else reject(new Error(delta.error?.current || "download interrompido"));
          };
          chrome.downloads.onChanged.addListener(listener);
        })
    )
    .catch((err) => {
      console.error("[meet-whisper] download falhou:", err);
      URL.revokeObjectURL(url);
      throw err;
    });
}

// Onde o arquivo de fato ficou, relativo à pasta de Downloads. O `uniquify` pode
// ter trocado "nome.txt" por "nome (1).txt"; só o nome do arquivo muda, a pasta
// é a pedida. null se o navegador não disser.
export function savedRelativePath(requested, absolute) {
  if (typeof requested !== "string" || typeof absolute !== "string" || !absolute) return null;
  const base = absolute.split(/[\\/]/).pop();
  if (!base) return null;
  const cut = requested.lastIndexOf("/");
  return cut >= 0 ? `${requested.slice(0, cut + 1)}${base}` : base;
}

/** O caminho relativo em que o download `downloadId` foi gravado, ou null. */
export async function savedPathOf(downloadId, requested) {
  try {
    const [item] = await chrome.downloads.search({ id: downloadId });
    return savedRelativePath(requested, item?.filename);
  } catch {
    return null;
  }
}
