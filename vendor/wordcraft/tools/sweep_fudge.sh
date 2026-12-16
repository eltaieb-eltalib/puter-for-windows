#!/bin/bash
cd ~/WordCraft-Word-Fidelity-Arabic
for cfg in "$@"; do
  sd=${cfg%,*}; cd_=${cfg#*,}
  WC_SPACE_D=$sd WC_CHAR_D=$cd_ target/release/wordcraft-cli convert ~/research.docx /tmp/sw.pdf >/dev/null 2>&1
  p=$(pdfinfo /tmp/sw.pdf 2>/dev/null | awk '/Pages/{print $2}')
  f=$(python3 tools/footnote_page_score.py /tmp/sw.pdf 2>&1 | tail -1 | awk '{print $3}')
  l=$(timeout 100 python3 tools/line_match.py ~/ref/word.pdf /tmp/sw.pdf 2>&1 | head -1 | grep -o '([0-9.]*%)')
  echo "sd=$sd cd=$cd_ pages=$p fn=$f lines=$l"
done
