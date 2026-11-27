# Capturas de interface

As imagens versionadas em `extension/docs/` foram regeneradas com a interface atual e aparecem na galeria do README.

Para atualizar, use o script existente, que renderiza as interfaces reais com dados fictícios e uma página de reunião simulada:

```bash
cd extension
npm ci
npm run build
npm install --no-save --package-lock=false playwright
npx playwright install chromium
node scripts/screenshots.cjs
```

Confira visualmente os arquivos gerados antes de versioná-los. Verifique nome Dither, símbolo, textura multiescala, tema e ausência de dados reais.

O mesmo script gera `banner.png`, o cabeçalho do README com o símbolo e o nome sobre o fundo claro em blocos (`node scripts/screenshots.cjs banner`).

A galeria do README usa `popup.png`, `popup-escuro.png` e `popup-gravando.png` lado a lado (240 px cada), seguida de `painel-gravando.png`, `transcricao.png` e `configuracoes.png`, com legendas descritivas e a indicação de que a reunião e os dados são simulados. Não usar mockups no lugar de capturas.
