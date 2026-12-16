# craft-docx (vendored)

Copy of `craft-docx` from https://github.com/storytold/craft-libs at rev d73e274a01408ef433a291a667e6014937d72165 (MIT OR Apache-2.0, licences in this directory). Used through `[patch]` in the root `Cargo.toml`.

Local changes (chart drawing, `src/read/chart*`), all to match Word 2010 on the Arabic research reference:
- data label style from the file (`c:dLbls`/`c:dLbl` text colour, bold, size; `inEnd`/`outEnd` positions)
- plot area inner `c:manualLayout`
- chart area with no `c:spPr` gets Word's classic thin grey frame; axes with no `c:spPr` draw black
- value axis tick text size, colour and Latin font from its `c:txPr`; outside tick marks
- number formats round halves up (37.25 to one decimal is 37.3)
