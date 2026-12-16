#!/bin/bash
cd ~/WordCraft-Word-Fidelity-Arabic
for cfg in "$@"; do
  mode=${cfg%,*}; dpi=${cfg#*,}
  WC_SP_MODE=$mode WC_SP_DPI=$dpi target/release/wordcraft-cli convert ~/research.docx /tmp/sw.pdf >/dev/null 2>&1
  p=$(pdfinfo /tmp/sw.pdf 2>/dev/null | awk '/Pages/{print $2}')
  f=$(python3 tools/footnote_page_score.py /tmp/sw.pdf 2>&1 | tail -1 | awk '{print $3}')
  l=$(timeout 100 python3 tools/line_match.py ~/ref/word.pdf /tmp/sw.pdf 2>&1 | head -1 | grep -o '([0-9.]*%)')
  echo "mode=$mode dpi=$dpi pages=$p fn=$f lines=$l"
done
