#!/usr/bin/awk -f
# bm25-search.awk — BM25 scoring for Claude Code JSONL logs
# Expects line-delimited JSON or JSONL. Does basic regex-based field extraction.
#
# Usage: awk -f bm25-search.awk -v query="shader fix blur" -v src="changelog" [ -v proj_filter="..." ] file.jsonl file.jsonl
# Optimized pass 2 may instead be a grep -n candidate stream on stdin: add
# -v candidate_numbered=1 and pass file.jsonl - so original fallback ids survive.

BEGIN {
    k1 = 1.2
    b = 0.75
    query_lower = tolower(query)
    denoise_on = (denoise == "" || denoise + 0 != 0)
    carto_scripts_re = "(cartographer-(search|facts|pulse|feed|standup|turbo|mcp|collision)\\.(sh|js)|(hit-rate|abandonment|prompt-intent)-report\\.js|(session|day|trust)-digest\\.js|(age-curve|eval-search|recall-join|codex-call-evidence|recall-practice-audit)\\.js)"
    query_names_carto = (query_lower ~ /(^|[^a-z0-9_])(cartographer-(search|facts|pulse|feed|standup|turbo|mcp|collision)|(hit-rate|abandonment|prompt-intent)-report|(session|day|trust)-digest|age-curve|eval-search|recall-join|codex-call-evidence|recall-practice-audit)([^a-z0-9_]|$)/)
    query_names_plan = (query_lower ~ /plan[[:space:]]+(updated|shown)/)
    # Tokenize the query
    nq = split(query_lower, qterms, /[^a-z0-9]+/)
    nq_distinct = 0
    for (i = 1; i <= nq; i++) {
        if (qterms[i] != "" && !(qterms[i] in query_terms)) nq_distinct++
        if (qterms[i] != "") query_terms[qterms[i]] = 1
    }
    nresults = 0
}

# Fast custom JSON extractor for known keys. Returns the string value with its
# escapes decoded, ending at the first UNESCAPED quote. Cutting at the first
# quote of any kind truncated every value holding \" and hid all text after it
# from this engine while explorer/server/bm25.js, which parses the JSON, still
# found it: 37,711 of 135,315 changelog summaries and 37,074 of 109,489
# tool-use summaries on 2026-09-25.
#
# Decoding matches extract_values in codex-transcript-to-turns.awk: \n \r \t
# (and \b \f) become a space and never a real control character, because the
# output is TSV. \" \\ \/ become the character. \uXXXX is left as written; it
# appears in 51 rows of the whole corpus.
function extract(json, field,    pat, val, q, n, parts, i) {
    pat = "\"" field "\"[[:space:]]*:[[:space:]]*\""
    if (!match(json, pat)) return ""
    val = substr(json, RSTART + RLENGTH)

    # Fast path, 70% of changelog summaries: no backslash before the first
    # quote, so that quote closes the value and nothing needs decoding.
    q = index(val, "\"")
    if (q > 0) val = substr(val, 1, q - 1)
    if (index(val, "\\") == 0) return val

    # Slow path: re-take the value as the longest run of plain characters and
    # escape pairs, so the scan runs inside awk's regex engine. Extracting every
    # changelog summary costs 1.97 s user this way against 1.88 s for the old
    # truncating cut; the per-character loop extract_values uses costs 3.84 s.
    val = substr(json, RSTART + RLENGTH)
    match(val, /^([^"\\]|\\.)*/)
    val = substr(val, 1, RLENGTH)
    # Park \\ first so its second backslash cannot pair with the next char.
    gsub(/\\\\/, "\001", val)
    gsub(/\\[nrtbf]/, " ", val)
    gsub(/\\"/, "\"", val)
    gsub(/\\\//, "/", val)
    if (index(val, "\001") == 0) return val
    # Restore through split, not gsub: a backslash in a gsub replacement is
    # read differently by BWK awk, gawk and mawk.
    n = split(val, parts, "\001")
    val = parts[1]
    for (i = 2; i <= n; i++) val = val "\\" parts[i]
    return val
}

# Numeric extractor — for "salience": 0.7 (no quotes around the value)
function extract_num(json, field,    pat, val) {
    pat = "\"" field "\"[[:space:]]*:[[:space:]]*"
    if (match(json, pat)) {
        val = substr(json, RSTART + RLENGTH)
        # Stop at first non-numeric (comma, brace, whitespace)
        sub(/[^0-9.\-].*/, "", val)
        return val
    }
    return ""
}

# Parse an ISO 8601-ish timestamp (2026-03-29T14:30:00...) to epoch seconds.
# Returns 0 if ts is empty, "?", or unparseable. Byte-for-byte the same
# arithmetic as ts_to_epoch() in cartographer-search.sh:rank_fuse, so the
# pre-truncation window here and the post-fusion window there agree on every
# boundary: a row this stage drops can never reach that one. Change both together
# (tests/unit/cli-timestamp-offsets.test.js).
function ts_to_epoch(ts,    y, mo, da, h, mi, days_from_year, mdays, days_from_month, total_days, oz, off) {
    if (ts == "" || ts == "?") return 0
    y = substr(ts, 1, 4) + 0
    if (y < 1970 || y > 2100) return 0
    mo = substr(ts, 6, 2) + 0
    da = substr(ts, 9, 2) + 0
    h = substr(ts, 12, 2) + 0
    mi = substr(ts, 15, 2) + 0
    days_from_year = (y - 1970) * 365 + int((y - 1969) / 4)
    split("0,31,59,90,120,151,181,212,243,273,304,334", mdays, ",")
    days_from_month = mdays[mo] + 0
    if (mo > 2 && y % 4 == 0) days_from_month++
    total_days = days_from_year + days_from_month + da - 1
    # A trailing UTC offset. Without it "20:00-07:00" read as 20:00Z, so the row
    # sat seven hours early in the window. "Z" or nothing is UTC.
    if (match(ts, /[+-][0-9][0-9]:?[0-9][0-9]$/) && RSTART > 11) {
        oz = substr(ts, RSTART)
        off = substr(oz, 2, 2) * 3600 + substr(oz, length(oz) - 1) * 60
        if (substr(oz, 1, 1) == "-") off = -off
    }
    return total_days * 86400 + h * 3600 + mi * 60 - off
}

# True when a record falls outside an active --since/--before window.
# Applied in pass 2 only: pass 1 owns ndocs, avgdl and df, and narrowing those
# to the window would recompute IDF over a handful of documents and silently
# reweight every surviving score. Filtering pass 2 alone leaves in-window scores
# byte-identical to an unwindowed run — the window changes which rows survive,
# never what they score. A record with no parseable timestamp is dropped when a
# window is active, matching rank_fuse.
function outside_window(record,    ts, ep) {
    if (since_epoch + 0 <= 0 && before_epoch + 0 <= 0) return 0
    ts = extract(record, "timestamp")
    ep = ts_to_epoch(ts)
    if (ep <= 0) return 1
    if (since_epoch + 0 > 0 && ep < since_epoch + 0) return 1
    if (before_epoch + 0 > 0 && ep > before_epoch + 0) return 1
    return 0
}

# Producers recall leaves out (-v exclude_providers="hermes,…", lowercase).
# Same rule as isExcludedProvider in provider-exclusion.js: the record's
# provider when it has one, else an event_id prefix "<name>-" or
# "turn-<name>-". Applied in pass 2 only, like the window, so IDF is unchanged.
function excluded_provider(record,    p, id, n, names, i) {
    if (exclude_providers == "") return 0
    p = tolower(extract(record, "provider"))
    if (p != "") return index("," exclude_providers ",", "," p ",") > 0
    id = extract(record, "event_id")
    n = split(exclude_providers, names, ",")
    for (i = 1; i <= n; i++) {
        if (names[i] == "") continue
        if (index(id, names[i] "-") == 1 || index(id, "turn-" names[i] "-") == 1) return 1
    }
    return 0
}

# Primary human-readable text of a record for recall hygiene checks (mirrors
# primarySummary() in explorer/server/bm25.js). Applied in pass 2 only so
# pass-1 corpus statistics (ndocs, avgdl, df) remain intact.
function primary_summary(record, src_type,    s) {
    if (src_type == "transcript") {
        s = extract(record, "text")
        if (s == "") s = extract(record, "content")
        return s
    }
    s = extract(record, "summary")
    if (s == "") s = extract(record, "display")
    if (s == "") s = extract(record, "description")
    if (s == "") s = extract(record, "prompt")
    return s
}

function is_candidate_noise(record, src_type,    etype_l, sum_l, rest) {
    if (!denoise_on) return 0
    sum_l = tolower(primary_summary(record, src_type))
    if (sum_l == "") return 0
    etype_l = tolower(extract(record, "type"))

    if (!query_names_carto) {
        if (etype_l == "tool_bash" || sum_l ~ /^[[:space:]]*ran:[[:space:]]/) {
            if (index(sum_l, "cartographer_purpose=") > 0) return 1
            if (sum_l ~ ("(\\[[[:space:]]+-[fx][[:space:]]+|(^|[^a-z0-9_])test[[:space:]]+-[fx][[:space:]]+)[^;&|]*" carto_scripts_re "([^a-z0-9_.-]|$)")) return 1
            if (sum_l ~ ("(^|[^a-z0-9_])(bash|sh|zsh|node)[[:space:]]+(-[a-z]+[[:space:]]+)*[\"\047`]?([^[:space:]\"\047`;|&()]*/)?" carto_scripts_re "([^a-z0-9_.-]|$)")) return 1
            if (sum_l ~ ("(^[[:space:]]*ran:[[:space:]]*|[;&|()`][[:space:]]*)([a-z_][a-z0-9_]*=(\"[^\"]*\"|\047[^\047]*\047|[^[:space:];&|()]+)[[:space:]]+)*[\"\047`]?([^[:space:]\"\047`;|&()]*/)?" carto_scripts_re "([^a-z0-9_.-]|$)")) return 1
        }
        if (sum_l ~ /^[[:space:]]*(===[[:space:]]*searching for:[[:space:]]*"|recall[[:space:]]+"[^"]*"[[:space:]]+[^0-9a-z"]+[[:space:]]+[0-9]+[[:space:]]+results?([^a-z0-9]|$)|\(turbo:[[:space:]]+warm explorer via[[:space:]]|\(call_id:[[:space:]]*call-|===[[:space:]]*(evt|git|turn|hermes|memory)-[a-z0-9_.-]+[[:space:]]*===[[:space:]]|===[[:space:]]*thread for:[[:space:]]|launching skill:[[:space:]]*(session-cartographer:)?remember([^a-z0-9_-]|$))/) {
            return 1
        }
    }

    if (!query_names_plan && sum_l ~ /^[[:space:]]*(plan updated:[[:space:]]*step[[:space:]]+[0-9]+[[:space:]]+of[[:space:]]+[0-9]+|plan shown[[:space:]]*\([0-9]+[[:space:]]+steps?\))/) {
        rest = sum_l
        while (sub(/^[[:space:]]*(plan updated:[[:space:]]*step[[:space:]]+[0-9]+[[:space:]]+of[[:space:]]+[0-9]+([[:space:]]+is[[:space:]]+[a-z ]+)?\.?|plan shown[[:space:]]*\([0-9]+[[:space:]]+steps?\)\.?)[[:space:]]*/, "", rest)) {}
        sub(/[[:space:]]*\|[[:space:]]*project:[[:space:]]*[^[:space:]]+[[:space:]]*$/, "", rest)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", rest)
        if (length(rest) < 16) return 1
    }
    return 0
}

# Helper to get the searchable text body from the JSON line
function get_search_text(line, src_type) {
    if (src_type == "transcript") {
        # Transcript content is often a nested array of tool_use blocks.
        # Instead of strict regex parsing, we flatten the structural JSON characters
        # into spaces. The BM25 IDF naturally deprioritizes schema keys like
        # "role" or "content" because they appear in every document (df ≈ ndocs).
        val = line
        gsub(/[{"}\\[\\]:,]/, " ", val)
        return val
    } else {
        # Other logs use summary, description, prompt, url, query, event_id
        val = ""
        f = extract(line, "summary"); if (f != "") val = val " " f
        f = extract(line, "description"); if (f != "") val = val " " f
        f = extract(line, "prompt"); if (f != "") val = val " " f
        f = extract(line, "url"); if (f != "") val = val " " f
        f = extract(line, "query"); if (f != "") val = val " " f
        f = extract(line, "event_id"); if (f != "") val = val " " f
        f = extract(line, "milestone"); if (f != "") val = val " " f
        f = extract(line, "cwd"); if (f != "") val = val " " f
        return val
    }
}

# Pass 1 (NR == FNR): Read corpus, build DF table, compute average doc length
NR == FNR {
    # If project filter is set, quickly check it
    if (proj_filter != "") {
        proj = extract($0, "project")
        if (tolower(proj) !~ tolower(proj_filter)) {
            next
        }
    }

    # Identify type of source
    is_transcript = ($0 ~ /"type"[[:space:]]*:[[:space:]]*"user"/ || $0 ~ /"type"[[:space:]]*:[[:space:]]*"assistant"/)
    if (src == "transcript" && !is_transcript) next

    body = get_search_text($0, src)
    if (body == "") next

    # Document frequency is only needed for query terms. The previous version
    # populated df[] for every token in the corpus on every search, which made
    # the zero-dependency fallback scale with vocabulary size as well as bytes.
    n = split(tolower(body), words, /[^a-z0-9]+/)
    total_dl += n
    ndocs++

    delete seen
    for (i = 1; i <= n; i++) {
        word = words[i]
        if ((word in query_terms) && !seen[word]++) {
            df[word]++
        }
    }
    next
}

# Pass 2 (!NR == FNR): Re-read corpus, score each document against the query
{
    if (ndocs == 0) exit

    # The shell may prefilter pass 2 with `grep -n` because only rows
    # containing at least one query token can score. Strip that transport
    # prefix while preserving the original source line for fallback ids.
    record = $0
    source_fnr = FNR
    if (candidate_numbered + 0 > 0 && match(record, /^[0-9]+:/)) {
        source_fnr = substr(record, 1, RLENGTH - 1) + 0
        record = substr(record, RLENGTH + 1)
    }

    avgdl = total_dl / ndocs

    if (proj_filter != "") {
        proj = extract(record, "project")
        if (tolower(proj) !~ tolower(proj_filter)) {
            next
        }
    }

    # Drop out-of-window rows BEFORE the END block truncates to max_results.
    # Ranking first and windowing afterwards keeps the max_results globally best
    # matches and then asks which happen to fall in the window — for a short
    # window that is almost none, so the keyword ladder arrived at fusion empty
    # while every stage reported success.
    if (outside_window(record)) next
    if (excluded_provider(record)) next

    is_transcript = (record ~ /"type"[[:space:]]*:[[:space:]]*"user"/ || record ~ /"type"[[:space:]]*:[[:space:]]*"assistant"/)
    if (src == "transcript" && !is_transcript) next

    body = get_search_text(record, src)
    if (body == "") next

    n = split(tolower(body), words, /[^a-z0-9]+/)
    delete tf
    for (i = 1; i <= n; i++) {
        word = words[i]
        if (word in query_terms) tf[word]++
    }

    score = 0
    # Evaluate BM25 formula against query words
    for (i = 1; i <= nq; i++) {
        q = qterms[i]
        if (q == "" || tf[q] == 0) continue

        idf = log((ndocs - df[q] + 0.5) / (df[q] + 0.5))
        if (idf < 0) idf = 0  # clamp common terms

        num = tf[q] * (k1 + 1)
        denom = tf[q] + k1 * (1 - b + b * (n / avgdl))
        score += idf * (num / denom)
    }

    if (score > 0) {
        # Drop self-referential recall invocations, echoed search envelopes, and
        # contentless plan-step ticks before full-coverage counting and max_results cap.
        if (is_candidate_noise(record, src)) next
        # full = the record contains every distinct query token, by presence
        # alone. rank_fuse counts these to tell a lookup from a browse; the
        # Explorer's scoreBM25 sets the same flag by the same rule. No df or
        # idf enters it, so the per-log statistics here cannot make the two
        # engines disagree about which records a query names.
        covered = 0
        for (t in query_terms) if (tf[t] > 0) covered++
        full = (nq_distinct > 0 && covered == nq_distinct) ? 1 : 0

        # Format TSV values: src, _rank_, key, ts, proj, summary, extras, etype, salience, full

        # Extract fields
        if (src == "transcript") {
            key = extract(record, "uuid")
            if (key == "") key = "transcript-" sid "-" source_fnr
            ts = extract(record, "timestamp")
            proj = (proj_filter != "") ? proj_filter : extract(record, "project")  # Often missing in line, passed down

            # Extract readable content from transcript JSON.
            # Try "text" (content blocks), "content" (string messages),
            # fall back to flattened body.
            summary = extract(record, "text")
            if (summary == "") summary = extract(record, "content")
            if (summary == "") summary = length(body) > 150 ? substr(body, 1, 150) : body
            # Clean up escaped characters
            gsub(/\\n/, " ", summary)
            gsub(/\\t/, " ", summary)
            gsub(/  +/, " ", summary)
            if (length(summary) > 200) summary = substr(summary, 1, 200)

            cwdf = extract(record, "cwd")
            extras = "transcript:" tpath "|session:" sid "|"
            if (cwdf != "") extras = extras "cwd:" cwdf "|"

            etype = "transcript:" extract(record, "type")

            # Use negative score as a sort key placeholder since we want descending order
            # Transcripts have no salience score yet — default 0.5 (neutral).
            results[++nresults] = sprintf("%f\t%s\t%d\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%d", -score, "transcript:" extract(record, "type"), 0, key, ts, pdir, summary, extras, etype, "0.5", full)
        } else {
            key = extract(record, "event_id")
            if (key == "") key = extract(record, "milestone")
            if (key == "") key = src "-" source_fnr

            ts = extract(record, "timestamp")
            proj = extract(record, "project")

            url = extract(record, "url")
            deeplink = extract(record, "deeplink")
            transcript = extract(record, "transcript_path")
            cwdf = extract(record, "cwd")
            sid = extract(record, "session_id")
            if (sid == "") sid = extract(record, "session")

            extras = ""
            if (url != "") extras = extras "url:" url "|"
            if (deeplink != "" && deeplink != "none") extras = extras "deeplink:" deeplink "|"
            if (transcript != "") extras = extras "transcript:" transcript "|"
            if (cwdf != "") extras = extras "cwd:" cwdf "|"
            if (sid != "") extras = extras "session:" sid "|"

            etype = extract(record, "type")
            if (etype == "") {
                # Align milestone-only rows with explorer/server/jsonl.js
                # (`milestone_<milestone>`), then fall back to event_id prefix or source.
                ms_kind = extract(record, "milestone")
                if (ms_kind != "") etype = "milestone_" ms_kind
                else if (key ~ /^git-/) etype = "git_commit"
                else etype = src
            }

            # Salience is a hook-emitted [0..1] strategic-weight signal. Old
            # events without the field default to 0.5 (neutral) so back-compat.
            sal = extract_num(record, "salience")
            if (sal == "") sal = "0.5"

            # extract() has already decoded JSON escapes, so \n and \t left
            # here are literal text: git_commit summaries hold \n as written
            # in the message. Flatten them for display, the double-backslash
            # form first so it leaves no stray backslash. Scoring already
            # happened on the body; this is display-only.
            gsub(/\\\\n/, " ", body)
            gsub(/\\\\t/, " ", body)
            gsub(/\\n/, " ", body)
            gsub(/\\t/, " ", body)
            gsub(/  +/, " ", body)

            results[++nresults] = sprintf("%f\t%s\t%d\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%d", -score, src, 0, key, ts, proj, body, extras, etype, sal, full)
        }
    }
}

END {
    # Shell out to sort by score (column 1 numeric), then re-assign rank 1-N (so RRF works)
    # We pass the results array directly to sort. Emit only the bounded
    # per-source candidate depth requested by the caller. Candidates below the
    # configured retrieval window are intentionally out of scope. Allowing
    # every weak OR-match through previously produced tens of thousands of
    # fusion candidates.
    # Output: src \t rank \t key \t ts \t proj \t summary \t extras \t etype \t salience \t full
    if (nresults > 0) {
        result_limit = max_results + 0
        if (result_limit <= 0 || result_limit > nresults) result_limit = nresults
        sort_cmd = "sort -n | awk -F'\\t' -v max_results=" result_limit " 'NR <= max_results { $3 = NR; for(i=2;i<=NF;i++) printf \"%s%s\", $i, (i==NF?\"\\n\":\"\\t\") }'"
        for (i = 1; i <= nresults; i++) {
            print results[i] | sort_cmd
        }
        close(sort_cmd)
    }
}
