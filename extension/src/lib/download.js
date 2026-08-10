// Download de um Blob com a limpeza que o chrome.downloads não faz sozinho: o
// object URL segura o blob inteiro na memória da página até ser revogado — num
// viewer que fica aberto por horas, cada download de áudio sem revoke é uma
// cópia da reunião presa na memória. Revoga quando o download termina (ou falha).

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  chrome.downloads
    .download({ url, filename, saveAs: false })
    .then((downloadId) => {
      const listener = (delta) => {
        if (delta.id !== downloadId || !delta.state) return;
        if (delta.state.current === "complete" || delta.state.current === "interrupted") {
          chrome.downloads.onChanged.removeListener(listener);
          URL.revokeObjectURL(url);
        }
      };
      chrome.downloads.onChanged.addListener(listener);
    })
    .catch((err) => {
      console.error("[meet-whisper] download falhou:", err);
      URL.revokeObjectURL(url);
    });
}
