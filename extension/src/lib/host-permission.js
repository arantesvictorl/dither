// Pedido de permissão de host para os endereços digitados nas configurações.
//
// Duas exigências do Firefox que o Chrome não tem:
// - o match pattern não aceita porta ("http://host:8787/*" lança erro). Sem porta,
//   o padrão vale para todas as portas do host, nos dois navegadores;
// - `permissions.request` precisa ser chamado ainda dentro do clique, antes de
//   qualquer `await`. Por isso não há `contains` antes: se a permissão já existe,
//   `request` devolve true sem perguntar.

export function originPattern(url) {
  try {
    const { protocol, hostname } = new URL(url);
    if (!hostname || !/^https?:$/.test(protocol)) return null;
    return `${protocol}//${hostname}/*`;
  } catch {
    return null;
  }
}

// Chame direto no handler do clique, sem `await` antes.
export async function requestHostPermissions(urls, permissions = chrome.permissions) {
  const patterns = urls.map(originPattern);
  if (patterns.includes(null)) return false;
  const origins = [...new Set(patterns)];
  if (!origins.length) return true;
  try {
    return await permissions.request({ origins });
  } catch (err) {
    console.warn("[dither] pedido de permissão falhou:", err?.message || err);
    return false;
  }
}
