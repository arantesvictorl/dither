# Capturas de interface

As imagens versionadas em `extension/docs/` ainda mostram a identidade anterior. Não devem ser apresentadas como capturas atuais.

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

Após validação, inserir no README uma galeria com `extension/docs/popup.png` e `extension/docs/popup-escuro.png` lado a lado (largura de aproximadamente 240 px cada), seguida de `painel-gravando.png`, `transcricao.png` e `configuracoes.png`. Usar legendas descritivas e indicar que a reunião e os dados são simulados. Não usar mockups no lugar de capturas.
