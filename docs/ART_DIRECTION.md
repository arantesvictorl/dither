# Direção artística

## Conceito

Dither é um espaço de trabalho para reuniões. A identidade parte da representação de sinais contínuos por unidades discretas. O nome vem do dithering, técnica que emprega variações controladas para reduzir artefatos de quantização. É uma referência conceitual, não uma afirmação de que toda textura implemente um algoritmo clássico.

A marca é escrita **Dither**, sem slogan. A identidade não deve restringir o produto à transcrição.

## Símbolo

<img src="../extension/icons/symbol.svg" alt="Símbolo do Dither" width="96">

As barras arredondadas à esquerda representam o sinal contínuo; à direita, a forma se fragmenta em quadrados. A moldura amarela e a tinta azul-escura preservam a silhueta em tamanhos pequenos.

A fonte de verdade é [symbol.svg](../extension/icons/symbol.svg). O módulo [brand.js](../extension/src/lib/brand.js) reutiliza o símbolo; `npm run icons` gera os PNGs. Não redesenhar o símbolo por tela.

## Geometria fragmentada

Formas sólidas se fragmentam em unidades menores. A textura é ambiental: grandes blocos dominam, subdivisões e detalhes aparecem pontualmente, e áreas de respiro preservam a hierarquia.

O [gerador atual](../extension/src/lib/dither-bg.js) utiliza blocos de 64 px, subdivisões de 32 px e fragmentos quadriculados de 8 px nas fronteiras entre tons. Um campo de ruído suave e um hash determinístico definem a distribuição. Não é um ladrilho repetido nem Bayer clássico. Canvas e SVG compartilham a geometria; preservar a escala em pixels CSS, sem esticar. Evitar diagonais periódicas e micro-pixels dominantes.

## Paleta

| Papel | Claro | Escuro |
|---|---|---|
| Fundo | `#EEEEE3` | `#22232A` |
| Blocos, tom 1 | `#E8E8DC` | `#272831` |
| Blocos, tom 2 | `#E2E2D5` | `#2C2E38` |
| Superfície | `#FFFFFF` | `#2D2E31` |
| Controles | `#F1F3F4` | `#3C4043` |
| Contornos | `#202124` | `#0B0C0E` |
| Texto | `#202124` | `#E8EAED` |

Amarelo `#FFD43B`: marca, ações primárias e seleção. Tinta do símbolo `#111A3D`. Vermelho `#FF5A5F`: gravação/parada ou falha conforme contexto. Verde `#2FCB71`: confirmação ou modo local. Laranja `#FFA726`: processamento ou envio externo. Não depender somente de cor para comunicar estados.

Esses valores correspondem às telas que carregam dither.css; conferir outras superfícies antes de alterar.

## Tipografia

Fredoka para títulos, marca, botões e elementos expressivos; Nunito para leitura, campos e texto corrido. Números tabulares onde a largura precisa permanecer estável. Fontes locais sob SIL OFL 1.1; licenças em [extension/fonts](../extension/fonts).

## Materialidade e interação

Cartões com contorno de 2 px, cantos arredondados e sombras sólidas. Botões em pílula simulam pressão deslocando-se sobre a sombra. Divisórias internas discretas. Preservar legibilidade, foco visível e contraste nos dois temas.

Movimento existente: resposta ao clique, pulso de gravação e equalizador. Como evolução, fragmentação e reorganização podem comunicar processamento quando tiverem função clara. Respeitar preferências de movimento reduzido; não animar continuamente o fundo.

## Linguagem

Usar termos diretos: gravar, parar, transcrever, anotar, salvar. Explicitar quando áudio permanece local ou é enviado a um serviço. Evitar slogans e promessas vagas.

## Manutenção

- [theme.css](../extension/theme.css): fontes e tokens compartilhados.
- [skin.css](../extension/skin.css): formas, sombras e estados.
- [dither.css](../extension/dither.css): ajustes de identidade e temas.
- [screenshots.cjs](../extension/scripts/screenshots.cjs): capturas com dados fictícios.

Reutilizar componentes, conferir ambos os temas e atualizar capturas após mudanças visuais. Não utilizar dados reais de reuniões na documentação.
