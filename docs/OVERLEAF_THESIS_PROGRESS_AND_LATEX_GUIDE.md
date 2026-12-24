# PFE Progress Analysis & Overleaf LaTeX Thesis Guide

**Project Title:** *Design and Evaluation of a Lightweight CRDT-Based Synchronization Layer for Intermittent-Connectivity Retail Systems in Low-Infrastructure Markets*  
**Repository:** `Lamarimohamed/SyncDeskFrontendDevelopment`  
**Verified Branch:** `fix/phase1-correctness` (branched from `main` @ `a2297b8`; source-code feature freeze active)  
**Date:** 2026-12-24

> **Academic Integrity Rule for Overleaf:**  
> Every engineering claim, formal definition, and verification metric in this document is **independently verified (`VERIFIED`)** against the codebase (`43` test files, `294` passing tests, `0` skipped, `1,000`-seed property proofs, mutation revert-checks, and live Docker Compose app-stack verification).  
> Final confirmatory benchmark tables are intentionally provided with **`[PENDING SUPERVISOR-APPROVED RUN]`** cells so that superseded historical numbers (`40/40`, `1100.77 ms`, etc.) are never mixed into the thesis before supervisor sign-off on `docs/SUPERVISOR_REVIEW_PACKAGE.md` (Decisions `D1`–`D10`).

---

## 1. Critical Analysis of What We Accomplished

### 1.1 Executive Trajectory of the Project

Across Milestones M1–M10 and the Phase 1 / Final Readiness forensic audit, the project evolved from a UI-first prototype with simulated synchronization into a **mathematically grounded, persistable, and mutation-tested distributed synchronization research prototype**.

Specifically, our work achieved five concrete technical milestones:

1. **Branch & Protocol Reconciliation (`4612cd0` → `a1e3095`):**
   - Reconciled two divergent development lines (`fbaf320` installation identity, bootstrap protocol, and containerized frontend proxy; `84794f1` CRDT hardening, `fsyncSync` durability, out-of-order replay, and `/v1/sync/metrics`) without losing history.
2. **Elimination of Client/Server Merge Drift (`277e806` — F6):**
   - Replaced ~215 lines of duplicated, divergent merge logic between browser (`MockRepository`) and server (`VersionedRetailRuntime`) with a single pure, deterministic, order-independent projection function `projectRetailState` (`src/domain/retailProjection.ts`).
   - Operations are deduplicated by `operationId` (throwing on conflicting payload reuse), sorted canonically by `(logicalTime, replicaId, operationId)`, and projected identically on every node.
3. **Data-Loss, Identity & Escrowed-Stock Ownership Hardening (F1–F5, F7, A0):**
   - **Unique Replica Identity (`cadb08d` — F1):** Eliminated the legacy shared `'replica-a7f2'` fallback that allowed two browsers to share an identity and double-spend escrowed stock.
   - **Atomic Batch Pre-Validation & Poisoned-Log Quarantine (`c03f0d7` — F2, F3):** Batches submitted to `POST /v1/sync/operations` are pre-validated atomically against `DurableOperationLog.checkConflict` (`409`) and `versionedRuntime.clone()` (`400`) before any entry is appended; corrupt historical log entries are quarantined on startup (`quarantinedEntries` on `/v1/sync/metrics`) instead of crashing the server.
   - **Chunked Offline Queue Sync (`9ca2101` — F4):** Offline queues larger than `100` operations or `512 KiB` are split in FIFO order with per-chunk acknowledgement and safe mid-stream resume.
   - **Safe First-Sync Bootstrap & Absence $\neq$ Delete (`471e737`, `a076e7e` — F5, F7):** Hydrating against an unseeded empty server no longer wipes local catalog data or fabricates tombstones; bootstrap returns `cursor` + `stockStates`, prevents fake client token minting, and logs visible conflict events for ignored (`no-effect`) stock operations.
   - **Forensic Restoration of Weakened Assertions & Authoritative Restore Token Ownership (`97e6b07`, `59e17fe` — A0/F5):** During our forensic audit, we discovered that merge `4612cd0` had removed four critical assertions in `distributedConvergence.test.ts` because `projectRetailState` minted `product.restore` tokens under `stockViewReplicaId` (causing every client to mint full stock rights for itself while the server minted them for `hub-server`). Restoring the `84794f1` assertions verbatim reproduced the defect immediately (`2 failed / 1 passed`). Fixing token ownership to `operation.replicaId` (with sentinel `'seed'` pool support and existing-rights accounting in `allocateRights`) resolved both failures and strengthened full-catalog equality checks.
4. **OR-Set Causal-Stability Garbage Collection & Anti-Resurrection Guard (`0eac1d3`, `1bd51f9` — F8, G1):**
   - Hardened `OrSet` (`src/backend/crdt/orSet.ts`) with a persisted $O(|M|)$ `collectedRemoveFrontier` vector. Whenever causal-stability GC discards a tombstone covered by remove event $(r, c)$, `collectedRemoveFrontier[r]` advances to $\max(\text{frontier}[r], c)$, and `merge(other)` rejects any delayed pre-GC snapshot whose `removeVector[r] < collectedRemoveFrontier[r]`.
   - Upgraded `gcExperiment.ts` and `runGcExperiment.ts` (`1bd51f9`) so `metadataSizeBytes` includes `collectedRemoveFrontier`, `manifest.json` records `gitCommit`, `environment`, `rawSha256`, and accurate failure status, and the CLI exits non-zero on any invariant violation.
5. **Mutation Revert-Check Verification, Acceptance Test Stabilization & Live Docker Validation (`cc3fc08`, `16bbc2c`, `21d2806`):**
   - Built `scripts/revert-check.sh` (`16bbc2c`), proving in isolated git worktrees that reverting the production diff of each fix causes its regression or property tests to fail.
   - Root-caused the flaky `localAcceptance.test.tsx` timeout to an omitted test-mode `LocalAuthService` 500 ms delay plus cold lazy-route transforms (`cc3fc08`) without raising Vitest's 5,000 ms timeout.
   - Built and verified the live Docker Compose application stack (`backend` + `frontend` reverse proxy + volume persistence across `docker compose restart backend`, `rc=0`) and fixed `/results` container permissions (`21d2806`), while proving why the 3-server push script (`validate-docker.sh` Step 4, `rc=1`) should be replaced by the hub-and-spoke real-client topology (Decision `D3 = 3A`).

### 1.2 Architectural Distinction You Must Emphasize in the Thesis

A key insight from our audit—essential for defending your thesis cleanly before the jury—is the **two-layer separation** in the codebase:

- **Layer 1 — Protocol-Level CRDT Core (`src/backend/crdt/orSet.ts`, `ReplicaSimulator`, `gcExperiment.ts`):** Implements the state-based Add-Wins Observed-Remove Set (OR-Set) with per-source `observedRemoveVectors`, causal-stability tombstone garbage collection, and the $O(|M|)$ `collectedRemoveFrontier` anti-resurrection guard. This is the **primary scientific evaluation subject** (verified by 1,000-seed property test `F8b` and `npm run research:gc`).
- **Layer 2 — Retail Application Demonstrator (`src/domain/retailProjection.ts`, `EscrowedStock`, `SyncEngine`, `MockRepository`, `server.ts`):** Implements an operation-based/log-reprojected HTTP V2 synchronization engine combining per-field LWW registers, explicit versioned product/category tombstones, and token-based non-negative escrowed inventory (`EscrowedStock`), verified across 3 real clients over HTTP and 1,000 randomized client schedules (`F9a`, `F9b`).

Stating this distinction explicitly prevents any reviewer confusion about where `OrSet.garbageCollect` executes versus how the retail PWA synchronizes over HTTP.

---

## 2. How to Discuss This Progress With Your Supervisor

When presenting your progress, frame the discussion in three short points:

1. **Engineering & Correctness Are Complete and Frozen:**
   - All 43 test suites (`294/294` tests) pass deterministically under pinned `pnpm 10.34.3`, TypeScript typecheck and Vite production build pass, Docker `frontend + backend` container persistence is verified live, and every bug fix was mutation-checked via `scripts/revert-check.sh`. Feature development is **frozen**.
2. **Two High-Risk Correctness Bugs Were Caught and Eliminated:**
   - *Delayed pre-GC snapshot resurrection* in `OrSet` (solved via `collectedRemoveFrontier` in $O(|M|)$ space, proven over 1,000 random network schedules).
   - *Initial stock-right ownership divergence* on `product.restore` (uncovered by restoring weakened assertions in `distributedConvergence.test.ts`, fixed by deterministic `operation.replicaId` token ownership).
3. **Only Ten Scope Sign-Offs Remain Before Running the Final $N=30$ Benchmark Matrix:**
   - Walk through the 1-page sign-off table in `docs/SUPERVISOR_REVIEW_PACKAGE.md` (`D1`–`D10`), recommending: OR-Set GC as primary contribution (`D7 = 7A`), escrowed stock as retail case study (`D6 = 6B`), hub-and-spoke real clients ↔ 1 server (`D3 = 3A`), $N = 30$ seeds with 95% CIs (`D2 = 2A`), no Yjs (`D9 = 9A`), and LAN fallback as Future Work (`D10 = 10A`).

---

## 3. Ready-to-Paste Overleaf LaTeX Sections

### 3.1 Recommended Overleaf Preamble Packages

Add these packages to your Overleaf `main.tex` preamble so all equations, algorithms, tables, and diagrams below compile cleanly:

```latex
% --- Recommended Overleaf Preamble Packages ---
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage{amsmath,amssymb,amsthm}
\usepackage{booktabs}
\usepackage{tabularx}
\usepackage{multirow}
\usepackage{algorithm}
\usepackage{algpseudocode}
\usepackage{tikz}
\usetikzlibrary{arrows.meta,positioning,shapes.geometric,fit,backgrounds}
\usepackage{hyperref}

\newtheorem{definition}{Definition}[section]
\newtheorem{invariant}{Safety Invariant}[section]
\newtheorem{assumption}{System Assumption}[section]
```

---

### 3.2 System Model & Architecture Section (LaTeX)

```latex
\section{System Architecture and Synchronization Model}
\label{sec:architecture}

To evaluate lightweight Conflict-Free Replicated Data Types (CRDTs) under the
intermittent connectivity typical of low-infrastructure retail environments,
SyncDesk separates its design into two complementary layers: (i) a
\emph{protocol-level state-based OR-Set layer} equipped with causal-stability
garbage collection, and (ii) an \emph{application-level retail synchronization
demonstrator} operating over an HTTP V2 synchronization protocol.

\begin{figure}[htbp]
\centering
\begin{tikzpicture}[
  node distance=1.2cm and 1.8cm,
  box/.style={draw, rounded corners=3pt, align=center, font=\footnotesize, minimum height=0.95cm, inner sep=5pt, fill=gray!8},
  core/.style={draw, rounded corners=3pt, align=center, font=\footnotesize, minimum height=0.95cm, inner sep=5pt, fill=blue!8},
  arrow/.style={-{Latex[length=2.2mm]}, thick}
]
  \node[box] (c1) {POS Client Replica $A$\\(\texttt{MockRepository} + \texttt{SyncEngine})};
  \node[box, below=0.9cm of c1] (c2) {POS Client Replica $B$\\(\texttt{MockRepository} + \texttt{SyncEngine})};
  \node[core, right=2.0cm of c1, yshift=-0.75cm] (proj) {Shared Pure Projection\\(\texttt{projectRetailState})\\Field-LWW + Tombstones + \texttt{EscrowedStock}};
  \node[box, right=1.8cm of proj] (srv) {HTTP V2 Hub Server\\(\texttt{DurableOperationLog}\\+ \texttt{FileReplicaStore})};

  \draw[arrow, <->] (c1.east) -- node[above, sloped, font=\scriptsize] {chunked POST / cursor GET} (proj.north west);
  \draw[arrow, <->] (c2.east) -- node[below, sloped, font=\scriptsize] {\texttt{/v1/bootstrap}, \texttt{/v1/sync/*}} (proj.south west);
  \draw[arrow, <->] (proj.east) -- (srv.west);
\end{tikzpicture}
\caption{Verified hub-and-spoke retail synchronization architecture. Both browser replicas and the backend runtime execute the identical pure projection module (\texttt{projectRetailState}), eliminating client--server merge drift by construction.}
\label{fig:syncdesk-arch}
\end{figure}

\subsection{Unified Order-Independent Retail Projection}
Earlier iterations of the prototype maintained separate merge implementations on
the client and server, creating divergence risks when operations arrived out of
order after a network partition. We unified both sides around a pure,
side-effect-free projection function:
\[
  \Sigma = \mathsf{projectRetailState}\bigl(\Sigma_0,\; \mathcal{O},\; r_{\mathrm{view}},\; \mathcal{A}\bigr),
\]
where $\Sigma_0$ denotes the baseline catalog and stock ledgers, $\mathcal{O}$ is an
unordered set of versioned operations, $r_{\mathrm{view}}$ is the local replica view
identifier, and $\mathcal{A}$ maps server-allocated bootstrap stock rights. Every
operation $o \in \mathcal{O}$ carries a total-order version tuple
$v(o) = (\tau, r, \mathit{opId})$ compared lexicographically by logical timestamp
$\tau \in \mathbb{N}$, UTF-8 replica identifier $r$, and operation identifier
$\mathit{opId}$. Deduplicating by $\mathit{opId}$ and sorting canonically prior to
application guarantees commutativity, associativity, and idempotence across
arbitrary delivery permutations.

\subsection{Bounded Non-Negative Inventory via Escrowed Stock Rights}
Whereas catalog attributes (name, price, description, availability) tolerate
concurrent Last-Writer-Wins (LWW) resolution, retail stock requires a strict
non-negativity invariant ($\mathrm{stock}(p) \ge 0$) during offline partitions.
SyncDesk models inventory for each product $p$ as an explicit token ledger
(\texttt{EscrowedStock}), where each unit corresponds to a uniquely identified
token $t$ with an explicit owner replica $\mathrm{owner}(t)$ and optional
consumption witness $\mathrm{consumedBy}(t)$:
\begin{enumerate}
  \item \textbf{Authoritative Initial Ownership:} When replica $r$ creates or
        restores a product via operation $\mathit{opId}$ with initial quantity
        $k$, tokens $\{p{:}\mathit{opId}{:}\text{initial}{:}0,\dots,k-1\}$ are
        deterministically assigned to $\mathrm{owner}(t) = r$ on every replica.
        Only sentinel server-pool seeds ($r = \texttt{"seed"}$) place tokens into
        the server's bootstrap allocation pool.
  \item \textbf{Offline Decrement Safety:} A decrement operation authored by
        replica $r$ over token set $T$ is applied if and only if
        $\forall t \in T:\; \mathrm{owner}(t) = r \land \mathrm{consumedBy}(t) = \bot$.
        Offline replicas without allocated rights reject unauthorized decrements
        locally without overselling.
\end{enumerate}
```

---

### 3.3 Formal OR-Set Causal-Stability GC & Anti-Resurrection Section (LaTeX)

This section formalizes the exact implementation in `src/backend/crdt/orSet.ts` (`adds`, `removes`, `removeVector`, `observedRemoveVectors`, and `collectedRemoveFrontier`).

```latex
\section{Causal-Stability Garbage Collection in State-Based OR-Sets}
\label{sec:orset-gc}

\subsection{Metadata Growth Problem and Stale-Snapshot Resurrection}
An Add-Wins Observed-Remove Set (OR-Set) associates each addition of element
$x$ at replica $r$ with a unique tag $u = (r, c) \in \mathcal{R} \times \mathbb{N}^+$.
Removing $x$ records tombstones covering all currently observed tags of $x$.
While this guarantees add-wins convergence under concurrent `add` and `remove`
operations, tombstone metadata grows monotonically with the cumulative number of
deletions.

Simply discarding tombstones once all replicas have observed them introduces a
subtle hazard under asynchronous networks: if a state snapshot $S_{\mathrm{old}}$
was transmitted \emph{before} garbage collection and delayed in flight, merging
$S_{\mathrm{old}}$ \emph{after} both the add-tag $u$ and its covering tombstone
have been purged re-inserts $u$ into $\mathsf{adds}$ without any matching
tombstone, silently \emph{resurrecting} the deleted element.

\subsection{State Representation and Formal Assumptions}

\begin{assumption}[System Model for Safe Garbage Collection]
\label{assump:gc-model}
Let $M \subset \mathcal{R}$ be a non-empty static replica membership ($|M| < \infty$).
\begin{enumerate}
  \item \textbf{Static Membership:} Every replica that originates or exchanges
        OR-Set state belongs to $M$, including temporarily disconnected replicas.
  \item \textbf{Monotonic Durable State:} Replicas durably persist their causal
        remove vector and collected frontier across restarts without rollback.
  \item \textbf{Asynchronous Non-FIFO Network:} State messages may be arbitrarily
        delayed, reordered, duplicated, or dropped; FIFO or causal transport is
        \emph{not} assumed.
\end{enumerate}
\end{assumption}

\begin{definition}[Hardened OR-Set State]
At each replica $i \in M$, the OR-Set state is a tuple
\[
  S_i = \bigl(A_i,\; R_i,\; V_i,\; O_i,\; F_i,\; w_i\bigr),
\]
where:
\begin{itemize}
  \item $A_i : X \to \mathcal{P}(\mathcal{T})$ maps each element $x$ to its active add-tags $u = (r, c)$;
  \item $R_i : X \to \mathcal{P}(\mathcal{T} \times \mathcal{E})$ maps each element $x$ to tombstones $(u, e)$, where $e = (r_e, c_e)$ is the greatest covering remove event;
  \item $V_i : M \to \mathbb{N}$ (\texttt{removeVector}) records the highest remove-event counter observed by $i$ from each origin $r \in M$;
  \item $O_i : M \times M \to \mathbb{N}$ (\texttt{observedRemoveVectors}) stores, for each peer $j \in M$ directly merged into $i$, the componentwise maximum of $V_j$ observed from $j$;
  \item $F_i : M \to \mathbb{N}$ (\texttt{collectedRemoveFrontier}) stores the highest remove-event counter per origin for which any tombstone has been garbage-collected;
  \item $w_i \in \mathbb{N}$ (\texttt{addCounterWatermark}) prevents tag-counter reuse after all tags of an element are collected.
\end{itemize}
An element $x$ is visible at replica $i$ ($\mathsf{has}_i(x)$) iff $\exists u \in A_i(x)$ such that $(u, \cdot) \notin R_i(x)$.
\end{definition}

\begin{algorithm}[htbp]
\caption{Frontier-Guarded Merge and Causal-Stability Garbage Collection}
\label{alg:orset-gc}
\begin{algorithmic}[1]
\Function{Merge}{$S_i, S_j$}
  \ForAll{$r \in \mathrm{dom}(F_i)$}
    \If{$V_j[r] < F_i[r]$}
      \State \Return $\mathsf{false}$ \Comment{Reject delayed pre-GC snapshot (anti-resurrection)}
    \EndIf
  \EndFor
  \State $A_i \gets A_i \cup A_j$;\quad $R_i \gets \mathsf{mergeMaxRemoveEvent}(R_i, R_j)$
  \State $V_i \gets \max(V_i, V_j)$;\quad $F_i \gets \max(F_i, F_j)$
  \State $O_i[j] \gets \max(O_i[j], V_j)$
  \State \Return $\mathsf{true}$
\EndFunction
\vspace{0.4em}
\Function{GarbageCollect}{$S_i, M$}
  \ForAll{$x \in \mathrm{dom}(R_i)$}
    \ForAll{$(u, e = (r_e, c_e)) \in R_i(x)$}
      \If{$V_i[r_e] \ge c_e \;\land\; \forall m \in M \setminus \{i\}:\; O_i[m][r_e] \ge c_e$}
        \State $R_i(x) \gets R_i(x) \setminus \{(u, e)\}$;\quad $A_i(x) \gets A_i(x) \setminus \{u\}$
        \State $F_i[r_e] \gets \max(F_i[r_e], c_e)$ \Comment{Advance $O(|M|)$ anti-resurrection frontier}
      \EndIf
    \EndFor
  \EndFor
\EndFunction
\end{algorithmic}
\end{algorithm}

\begin{invariant}[Zero Resurrection Under Delayed Snapshots]
\label{inv:no-resurrection}
Under Assumption~\ref{assump:gc-model}, once $(u, e)$ with $e = (r_e, c_e)$ is
collected at replica $i$, every member $m \in M$ already satisfies
$V_m[r_e] \ge c_e$ by monotonicity of $V_m$. Consequently, any snapshot $S_j$
still carrying $u$ without knowledge of $e$ necessarily has $V_j[r_e] < c_e \le F_i[r_e]$
and is rejected by Line~3 of Algorithm~\ref{alg:orset-gc}, whereas every current or
post-GC replica state satisfies $V_m \ge F_i$ and merges normally. The persistent
space overhead of $F_i$ is bounded by $O(|M|)$ integers, independent of the total
number of historical deletions.
\end{invariant}
```

---

### 3.4 Engineering Verification & Mutation Audit Section (LaTeX)

All numbers in Table `\ref{tab:verification-evidence}` are **executed and verified (`VERIFIED`)** on `fix/phase1-correctness` (`8fa54b7` / `c50b27f`).

```latex
\section{Implementation Verification and Correctness Audit}
\label{sec:verification}

Before conducting performance benchmarks, we subjected the synchronization layer
to a multi-stage correctness audit combining unit/integration suites, randomized
property-based testing, isolated-worktree mutation revert-checks, and live
container persistence verification.

\begin{table}[htbp]
\centering
\caption{Independently Verified Engineering Correctness Evidence (\texttt{fix/phase1-correctness})}
\label{tab:verification-evidence}
\footnotesize
\begin{tabularx}{\textwidth}{@{}llX@{}}
\toprule
\textbf{Verification Layer} & \textbf{Observed Outcome} & \textbf{Scope and Invariants Checked} \\
\midrule
Automated Test Suite & \textbf{43 / 43 files PASS} (\textbf{294 / 294 tests}, 0 skipped) & Executed under pinned \texttt{pnpm 10.34.3} and Node \texttt{v22.23.5}; \texttt{tsc --noEmit} and production Vite bundle pass cleanly. \\
\addlinespace[3pt]
OR-Set GC Property Proof (\texttt{F8b}) & \textbf{1,000 / 1,000 seeds PASS} (0 resurrections) & Randomized concurrent \texttt{add}/\texttt{remove}, network partitions, GC cycles, delayed pre-GC snapshot replay, and replica restarts checked against an uncollected ground-truth OR-Set oracle. \\
\addlinespace[3pt]
Real-Client Sync Property Proof (\texttt{F9a}) & \textbf{1,000 / 1,000 seeds PASS} (100\% convergence) & 3 real \texttt{SyncEngine} + \texttt{MockRepository} clients against \texttt{DurableOperationLog} + \texttt{VersionedRetailRuntime} with offline edits, duplicate pushes, out-of-order pulls, and client/server restarts; asserts $C_1 = C_2 = C_3 = S = \mathsf{projectRetailState}(\mathcal{O}_{\mathrm{acc}})$ and $\mathrm{stock} \ge 0$. \\
\addlinespace[3pt]
Mutation Revert-Check Audit & \textbf{8 / 8 fixes verified} (\texttt{scripts/revert-check.sh}) & Each production fix (\texttt{cadb08d}, \texttt{c03f0d7}, \texttt{9ca2101}, \texttt{471e737}, \texttt{277e806}, \texttt{a076e7e}, \texttt{0eac1d3}, \texttt{97e6b07}) was reverse-applied in an isolated git worktree; guarding tests failed as required. \\
\addlinespace[3pt]
Docker App-Stack Persistence & \textbf{PASS} (exit code \texttt{0}) & \texttt{docker compose up -d --build backend frontend}: healthchecks pass, \texttt{/api} reverse proxy writes V2 operations, and catalog state survives \texttt{docker compose restart backend}. \\
\bottomrule
\end{tabularx}
\end{table}
```

---

### 3.5 Experimental Methodology & Result Table Templates (LaTeX — Ready for Post-Approval Data)

Use these exact table structures in your Evaluation chapter. Keep the placeholder cells until your supervisor signs off on `D1`–`D10` and we execute the final $N = 30$ runs.

```latex
\section{Experimental Evaluation}
\label{sec:evaluation}

\subsection{Experimental Protocol and Provenance Controls}
To prevent measurement artifacts, every experimental run generated via
\texttt{npm run research:gc} writes immutable artifacts (\texttt{config.json},
\texttt{raw.jsonl}, \texttt{summary.json}, and \texttt{manifest.json} with
exclusive file creation \texttt{wx}) recording the exact Git commit hash,
Node.js runtime metadata, SHA-256 configuration digest, and SHA-256 raw-output
checksum. Failed or non-converged trials are retained in \texttt{raw.jsonl}
without replacement and force a non-zero process exit status. Total serialized
OR-Set metadata explicitly accounts for active tags, tombstones,
\texttt{removeVector}, \texttt{observedRemoveVectors}, and the
\texttt{collectedRemoveFrontier} guard.

% TODO: Populate Table~\ref{tab:gc-results} ONLY after supervisor approval of Decisions D1--D10
% and execution of the final N=30 seeded matrix. Do NOT insert superseded pre-audit numbers.
\begin{table}[htbp]
\centering
\caption{OR-Set Metadata Growth and Causal-Stability Garbage Collection Across Matched Seeds ($N = \text{[TBD, proposed } 30\text{]}$)}
\label{tab:gc-results}
\footnotesize
\begin{tabular}{@{}lcccccc@{}}
\toprule
\textbf{Scenario} & \textbf{GC} & \textbf{Conv. (\%)} & \textbf{Resurrections} & \textbf{Tombstones (B)} & \textbf{Frontier (B)} & \textbf{Total Metadata (B)} \\
\midrule
\texttt{online-no-gc}          & Off & \texttt{[PENDING]} & \texttt{[PENDING]} & \texttt{[PENDING]} & \texttt{[PENDING]} & \texttt{[PENDING]} \\
\texttt{online-gc}             & On  & \texttt{[PENDING]} & \texttt{[PENDING]} & \texttt{[PENDING]} & \texttt{[PENDING]} & \texttt{[PENDING]} \\
\texttt{delayed-replica-no-gc} & Off & \texttt{[PENDING]} & \texttt{[PENDING]} & \texttt{[PENDING]} & \texttt{[PENDING]} & \texttt{[PENDING]} \\
\texttt{delayed-replica-gc}    & On  & \texttt{[PENDING]} & \texttt{[PENDING]} & \texttt{[PENDING]} & \texttt{[PENDING]} & \texttt{[PENDING]} \\
\bottomrule
\end{tabular}
\end{table}

\subsection{Threats to Validity and Scope Limitations}
\begin{itemize}
  \item \textbf{Static Membership Assumption:} Causal-stability GC in
        Algorithm~\ref{alg:orset-gc} requires known membership $M$. A permanently
        departed replica that is never removed from $M$ safely stalls tombstone
        reclamation (favoring safety over space); dynamic membership leases are
        left to future work.
  \item \textbf{Escrowed Stock Ledger Compaction:} While OR-Set tombstones are
        garbage-collected via causal stability, \texttt{EscrowedStock} retains
        its token consumption history and grows linearly with stock operations.
  \item \textbf{Prototype Security Boundary:} The HTTP V2 server is a local
        research prototype without client authentication or cryptographic
        replica-identity attestation.
  \item \textbf{Application-Layer Byte Accounting:} Reported payload sizes
        measure exact UTF-8 JSON payloads at the application/HTTP body boundary,
        excluding TCP/IP and HTTP header framing.
\end{itemize}
```

---

## 4. Suggested Thesis Chapter Outline for Overleaf

| Chapter | Title | Source Material Already Ready in Repo | Status |
|---|---|---|---|
| **Ch. 1** | Introduction & Problem Statement | Low-infrastructure retail intermittency context; candidate RQ1–RQ4 & H1–H4 (`docs/research-spec.md`) | Draft ready; lock RQ wording after supervisor meeting |
| **Ch. 2** | Background & Related Work | State- vs. op-based CRDTs, LWW, PN-Counter, Add-Wins OR-Set, causal stability, bounded/escrowed counters | Add formal literature citations (Shapiro et al., Bieniusa et al., Balegas et al., Almeida et al.) |
| **Ch. 3** | System Architecture & Formal Design | §3.2 & §3.3 LaTeX above (`projectRetailState`, `OrSet` + `collectedRemoveFrontier`, `EscrowedStock`, HTTP V2 bootstrap/chunking) | **100% verified & ready to compile in Overleaf** |
| **Ch. 4** | Implementation & Correctness Verification | §3.4 LaTeX above (`294/294` tests, `1,000`-seed `F8b` & `F9a` property proofs, `revert-check.sh` mutation audit, Docker persistence) | **100% verified & ready to compile in Overleaf** |
| **Ch. 5** | Experimental Methodology & Results | §3.5 LaTeX above + 13 operational metric definitions (`docs/research-spec.md` §4) | **Methodology ready**; fill result tables after supervisor approves `D1`–`D10` |
| **Ch. 6** | Threats to Validity, Limitations & Future Work | §3.5 LaTeX above (`docs/PFE_FINAL_READINESS_AUDIT.md` §G: static $M$, stock compaction, auth, LAN fallback) | **Ready to compile in Overleaf** |
