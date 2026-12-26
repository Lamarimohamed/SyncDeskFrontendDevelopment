# Master's Thesis — Overleaf LaTeX Project

**Theme:** *Design and Evaluation of a Delta-State CRDT Synchronization Protocol for Hybrid Network Architectures*  
**Authors:** Mohamed Lamari & Touiker Mohamed Mehdi  
**Supervisor:** Prof. BOUHOUCHE ABDELWAHID  
**Institution:** University of August 20, 1955 - Skikda — Faculty of Science, Department of Computer Science  
**Academic Year:** 2026 - 2027

## How to Open in Overleaf

1. Download or locate `SyncDesk_Master_Thesis_Overleaf.zip` in this directory.
2. In Overleaf, click **New Project → Upload Project** and select `SyncDesk_Master_Thesis_Overleaf.zip`.
3. Open **Menu → Settings**:
   - **Compiler:** `XeLaTeX` *(required for Arabic/French/English `polyglossia` + `Amiri` font)*
   - **Main document:** `main.tex`
4. Click **Recompile**.

## Directory Layout

- `main.tex` — Master document (`report`, A4, `#44546A` / `#C00000` styling from `Graduation.docx`)
- `latexmkrc` — Automatic XeLaTeX + BibTeX build config
- `references.bib` — Verified BibTeX bibliography
- `assets/` — Extracted institutional logos (`logo_left.jpg`, `logo_right.png`) from `Graduation.docx`
- `frontmatter/` — Cover page, Acknowledgements, Dedications (×2), Abstract/Résumé, Arabic `ملخص`, List of Abbreviations
- `chapters/` — General Introduction, Chapters 1–5 (with TikZ diagrams, formal algorithms, and PGFPlots figures generated from verified CSV metrics), General Conclusion

## Local Compilation (Optional)

```bash
cd thesis-overleaf
latexmk -xelatex -interaction=nonstopmode -halt-on-error main.tex
```

## Notes Before Final Defense Submission

- `frontmatter/01_cover.tex` follows the clean official Skikda cover template (no placeholder jury rows); add a jury block only if required for final defense printing.
- The cover page's two Arabic sentences default to the bundled open-source calligraphic font `assets/fonts/ae_Tholoth.ttf` (GPL Arabeyes). To render byte-identical Microsoft Windows **Andalus** in Overleaf, upload `C:\Windows\Fonts\andlso.ttf` to `assets/fonts/andlso.ttf` and click **Recompile** (`main.tex` prioritizes it automatically).
- Re-run Chapter 5 tables/plots after executing the final supervisor-approved $N = 30$ native `sch_netem` benchmark matrix (and optional Yjs/Automerge baselines).
