use crate::error::CoreError;
use crate::types::{ProbeResult, RestoreOutcome, SourcePosition};

pub fn build_probe_js(profile_json: Option<&str>, provider_id: &str) -> String {
    let profile_literal = match profile_json {
        Some(raw) if !raw.trim().is_empty() => {
            serde_json::from_str::<serde_json::Value>(raw)
                .ok()
                .and_then(|v| serde_json::to_string(&v).ok())
                .unwrap_or_else(|| "null".to_string())
        }
        _ => "null".to_string(),
    };
    let provider_literal = serde_json::to_string(provider_id).unwrap_or_else(|_| "\"\"".to_string());

    format!(
        r##"(() => {{
  const PROFILE = {profile_literal};
  const PROVIDER_ID = {provider_literal};
  const nowIso = new Date().toISOString();
  const pageUrl = String(window.location && window.location.href ? window.location.href : "");
  const pageTitle = String(document.title || "").trim();

  let parsedUrl = null;
  try {{
    parsedUrl = new URL(pageUrl);
  }} catch (_) {{}}

  const host = parsedUrl ? parsedUrl.hostname : "";
  const isKindleReaderHost = host.toLowerCase() === "read.amazon.co.jp";
  const isKindleProvider = PROVIDER_ID === "kindle-jp" || host.toLowerCase().endsWith("amazon.co.jp");

  function applyTransforms(values, transforms, many) {{
    let items = values.slice();
    let isMany = Boolean(many);
    for (const tr of (transforms || [])) {{
      if (tr.transform === "trim") {{
        items = items.map((s) => String(s).trim());
      }} else if (tr.transform === "split") {{
        isMany = true;
        const sep = tr.separator || ",";
        const next = [];
        for (const s of items) {{
          for (const part of String(s).split(sep)) {{
            const t = part.trim();
            if (t) next.push(t);
          }}
        }}
        items = next;
      }} else if (tr.transform === "replace" && tr.pattern) {{
        const re = new RegExp(tr.pattern);
        const rep = tr.value != null ? String(tr.value) : "";
        items = items.map((s) => String(s).replace(re, rep));
      }} else if (tr.transform === "resolveUrl") {{
        items = items.map((s) => {{
          try {{
            return new URL(String(s).trim(), pageUrl).toString();
          }} catch (_) {{
            return String(s).trim();
          }}
        }});
      }}
    }}
    if (isMany) {{
      const filtered = items.map((s) => String(s).trim()).filter(Boolean);
      return filtered.length ? filtered.join(", ") : null;
    }}
    const first = items.length ? String(items[0]).trim() : "";
    return first ? first : null;
  }}

  function extractField(rule, vars) {{
    if (!rule || !rule.method) return null;
    if (rule.method === "url" && rule.pattern) {{
      const re = new RegExp(rule.pattern);
      const m = re.exec(pageUrl) || (parsedUrl ? re.exec(parsedUrl.pathname) : null);
      if (!m) return null;
      const raw = (rule.capture && m.groups && m.groups[rule.capture]) || m[1] || m[0];
      if (!raw) return null;
      return applyTransforms([raw], rule.transforms, rule.many);
    }}
    if (rule.method === "css" && rule.selector) {{
      const els = Array.from(document.querySelectorAll(rule.selector));
      if (!els.length) return null;
      const picked = rule.many ? els : [els[0]];
      const vals = [];
      for (const el of picked) {{
        const raw = rule.attribute ? el.getAttribute(rule.attribute) : el.textContent;
        if (raw != null) vals.push(String(raw));
      }}
      if (!vals.length) return null;
      return applyTransforms(vals, rule.transforms, rule.many);
    }}
    if (rule.method === "template" && typeof rule.value === "string") {{
      let missing = false;
      const out = rule.value.replace(/\{{([a-zA-Z0-9_]+)\}}/g, (_, k) => {{
        if (vars[k] != null && String(vars[k]) !== "") return String(vars[k]);
        missing = true;
        return "";
      }});
      if (missing || !out.trim()) return null;
      return applyTransforms([out], rule.transforms, rule.many);
    }}
    return null;
  }}

  let matchedPageId = null;
  let restrictedMessage = null;
  let workIdFromSite = null;
  let extractedTitle = null;
  let extractedAuthor = null;
  let chapterId = null;
  let chapterTitle = null;
  const profileId = (PROFILE && PROFILE.id) ? String(PROFILE.id) : PROVIDER_ID;

  if (PROFILE && Array.isArray(PROFILE.pages) && !isKindleReaderHost) {{
    for (const page of PROFILE.pages) {{
      if (!page.pattern) continue;
      let re;
      try {{
        re = new RegExp(page.pattern);
      }} catch (_) {{
        continue;
      }}
      const m = re.exec(pageUrl) || (parsedUrl ? re.exec(parsedUrl.pathname) : null);
      if (!m) continue;
      matchedPageId = page.id || null;
      const vars = {{
        scheme: parsedUrl ? parsedUrl.protocol.replace(":", "") : "https",
        host,
        path: parsedUrl ? parsedUrl.pathname : "",
        url: pageUrl,
        ...(m.groups || {{}})
      }};

      if (Array.isArray(page.conditions)) {{
        for (const cond of page.conditions) {{
          if (!cond.selector || !cond.pattern) continue;
          const cRe = new RegExp(cond.pattern);
          for (const el of Array.from(document.querySelectorAll(cond.selector))) {{
            if (cRe.test(el.textContent || "") && cond.status === "restricted") {{
              restrictedMessage = cond.message || "Restricted content";
              break;
            }}
          }}
          if (restrictedMessage) break;
        }}
      }}

      const fields = page.fields || {{}};
      const deferred = [];
      for (const [k, rule] of Object.entries(fields)) {{
        if (rule && rule.method === "template") {{
          deferred.push([k, rule]);
          continue;
        }}
        const v = extractField(rule, vars);
        if (v != null) vars[k] = v;
      }}
      for (const [k, rule] of deferred) {{
        const v = extractField(rule, vars);
        if (v != null) vars[k] = v;
      }}

      workIdFromSite = vars.productId || vars.workId || null;
      extractedTitle = vars.title || null;
      extractedAuthor = vars.author || null;
      chapterId = vars.chapterId || null;
      if (matchedPageId === "chapter") {{
        chapterTitle = vars.chapterTitle || vars.title || null;
      }} else {{
        chapterTitle = vars.chapterTitle || null;
      }}
      break;
    }}
  }}

  let kindleLocation = null;
  let spreadMode = "single";

  if (isKindleReaderHost || isKindleProvider) {{
    if (!workIdFromSite && parsedUrl) {{
      const qAsin = parsedUrl.searchParams.get("asin") || parsedUrl.searchParams.get("ASIN");
      if (qAsin && /^[A-Z0-9]{{10}}$/i.test(qAsin.trim())) {{
        workIdFromSite = qAsin.trim().toUpperCase();
      }}
      if (!workIdFromSite) {{
        const mPath = pageUrl.match(/(?:\/dp\/|\/gp\/product\/|\/manga\/|[?&]asin=)(B0[A-Z0-9]{{8}}|[A-Z0-9]{{10}})/i);
        if (mPath) workIdFromSite = mPath[1].toUpperCase();
      }}
      if (!workIdFromSite) {{
        const asinEl = document.querySelector("[data-asin]");
        const attr = asinEl && asinEl.getAttribute("data-asin");
        if (attr && /^[A-Z0-9]{{10}}$/i.test(attr.trim())) {{
          workIdFromSite = attr.trim().toUpperCase();
        }}
      }}
    }}

    if (isKindleReaderHost) {{
      matchedPageId = matchedPageId || "reader";
      const titleEl = document.querySelector("#kindleReader_bookTitle, [data-testid=book-title], .kr-book-title, .book-title, header h1");
      if (titleEl && titleEl.textContent && titleEl.textContent.trim()) {{
        extractedTitle = titleEl.textContent.trim();
      }} else if (!extractedTitle && pageTitle && !/^kindle cloud reader$/i.test(pageTitle)) {{
        extractedTitle = pageTitle.replace(/[-|]\s*Kindle Cloud Reader$/i, "").trim() || null;
      }}
      const authorEl = document.querySelector("#kindleReader_bookAuthor, [data-testid='book-author'], .kr-book-author, .book-author");
      if (authorEl && authorEl.textContent && authorEl.textContent.trim()) {{
        extractedAuthor = authorEl.textContent.trim();
      }}

      const bodyText = (document.body && document.body.innerText) ? document.body.innerText : (document.body ? document.body.textContent || "" : "");
      const locMatchers = [
        /\bLocation\s+(\d+)/i,
        /\bLoc\.?\s+(\d+)/i,
        /位置\s*No\.?\s*(\d+)/,
        /位置\s*(\d+)/
      ];
      for (const re of locMatchers) {{
        const m = re.exec(bodyText);
        if (m && m[1]) {{
          kindleLocation = m[1];
          break;
        }}
      }}
      if (!kindleLocation) {{
        const pct = /\b(\d{{1,3}})%/.exec(bodyText);
        if (pct && pct[1]) kindleLocation = pct[1] + "%";
      }}

      const spreadAttrEl = document.querySelector("[data-spread]");
      const spreadAttr = spreadAttrEl ? spreadAttrEl.getAttribute("data-spread") : null;
      if (spreadAttr === "paired" || spreadAttr === "two-page") {{
        spreadMode = "paired";
      }} else if (spreadAttr === "single" || spreadAttr === "one-page") {{
        spreadMode = "single";
      }} else {{
        const cols = Array.from(document.querySelectorAll(".kr-column, .kindleReader_page, .page-column, [id*='column_'], iframe, canvas"))
          .map((el) => el.getBoundingClientRect())
          .filter((r) => r.width > 120 && r.height > 160 && r.bottom > 0 && r.right > 0 && r.left < window.innerWidth);
        let pairedFound = false;
        for (let i = 0; i < cols.length; i++) {{
          for (let j = i + 1; j < cols.length; j++) {{
            if (Math.abs(cols[i].top - cols[j].top) < 48 && Math.abs(cols[i].left - cols[j].left) > 100) {{
              pairedFound = true;
              break;
            }}
          }}
          if (pairedFound) break;
        }}
        spreadMode = pairedFound ? "paired" : (cols.length >= 1 ? "single" : "unknown");
      }}
    }}
  }}

  const identityKey = workIdFromSite
    ? (profileId === "kindle-jp" ? `kindle-jp:${{workIdFromSite}}` : `site:${{profileId}}:${{workIdFromSite}}`)
    : null;

  function collectBodyParagraphs(container) {{
    const ps = Array.from(container.querySelectorAll("p")).filter((el) => {{
      if (el.closest("header, footer, nav, #atitle, .chapter-title, h1, h2, h3")) return false;
      return Boolean((el.textContent || "").trim());
    }});
    if (ps.length > 0) return ps;
    const blocks = Array.from(container.querySelectorAll("div.p, .content-line")).filter((el) => Boolean((el.textContent || "").trim()));
    if (blocks.length > 0) return blocks;
    return (container.textContent || "").trim() ? [container] : [];
  }}

  function buildTextSegments(el) {{
    const segments = [];
    let total = 0;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {{
      const len = node.data ? node.data.length : 0;
      if (len > 0) {{
        segments.push({{ node, start: total, end: total + len }});
        total += len;
      }}
    }}
    return {{ segments, total }};
  }}

  function measureCharRect(range, segments, charIdx) {{
    let lo = 0;
    let hi = segments.length - 1;
    let seg = segments[0];
    while (lo <= hi) {{
      const mid = (lo + hi) >> 1;
      const cur = segments[mid];
      if (charIdx < cur.start) {{
        hi = mid - 1;
      }} else if (charIdx >= cur.end) {{
        lo = mid + 1;
      }} else {{
        seg = cur;
        break;
      }}
    }}
    const localOffset = Math.max(0, Math.min(seg.node.data.length - 1, charIdx - seg.start));
    range.setStart(seg.node, localOffset);
    range.setEnd(seg.node, Math.min(seg.node.data.length, localOffset + 1));
    return range.getBoundingClientRect();
  }}

  let direction = "vertical-rl";
  let paragraphIndex = null;
  let charOffset = null;
  let firstLineSnippet = null;

  const containerSelectors = ["#acontent", ".chapter-content", "#nr1", "article", "main"];
  let bodyContainer = null;
  for (const sel of containerSelectors) {{
    const el = document.querySelector(sel);
    if (el && (el.textContent || "").trim().length > 0) {{
      bodyContainer = el;
      break;
    }}
  }}

  if (bodyContainer && !isKindleReaderHost) {{
    const cs = window.getComputedStyle(bodyContainer);
    const rootCs = window.getComputedStyle(document.documentElement);
    const wm = String((cs && cs.writingMode) || (rootCs && rootCs.writingMode) || "horizontal-tb").toLowerCase();
    const isVerticalRl = wm.includes("vertical-rl");
    direction = isVerticalRl ? "vertical-rl" : "horizontal-tb";

    if (cs && parseInt(cs.columnCount || "1", 10) >= 2) {{
      spreadMode = "paired";
    }}

    const vpTop = 0;
    const vpLeft = 0;
    const vpRight = window.innerWidth || document.documentElement.clientWidth || 1024;
    const vpBottom = window.innerHeight || document.documentElement.clientHeight || 768;

    const paragraphs = collectBodyParagraphs(bodyContainer);
    const candidates = [];
    for (let idx = 0; idx < paragraphs.length; idx++) {{
      const rect = paragraphs[idx].getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (isVerticalRl) {{
        if (rect.left < vpRight - 1 && rect.right > vpLeft + 1 && rect.bottom > vpTop + 1 && rect.top < vpBottom - 1) {{
          candidates.push({{ idx, el: paragraphs[idx], rect }});
        }}
      }} else {{
        if (rect.bottom > vpTop + 1 && rect.top < vpBottom - 1 && rect.right > vpLeft + 1 && rect.left < vpRight - 1) {{
          candidates.push({{ idx, el: paragraphs[idx], rect }});
        }}
      }}
    }}

    if (candidates.length > 0) {{
      if (isVerticalRl) {{
        candidates.sort((a, b) => {{
          const ar = Math.min(a.rect.right, vpRight);
          const br = Math.min(b.rect.right, vpRight);
          if (Math.abs(br - ar) > 1) return br - ar;
          return a.rect.top - b.rect.top;
        }});
      }} else {{
        candidates.sort((a, b) => {{
          const at = Math.max(a.rect.top, vpTop);
          const bt = Math.max(b.rect.top, vpTop);
          if (Math.abs(at - bt) > 1) return at - bt;
          return a.rect.left - b.rect.left;
        }});
      }}

      const chosen = candidates[0];
      paragraphIndex = chosen.idx;
      const {{ segments, total }} = buildTextSegments(chosen.el);
      const fullText = chosen.el.textContent || "";

      if (segments.length > 0 && total > 0) {{
        const range = document.createRange();
        let lo = 0;
        let hi = total - 1;
        let best = 0;

        if (isVerticalRl) {{
          while (lo <= hi) {{
            const mid = (lo + hi) >> 1;
            const r = measureCharRect(range, segments, mid);
            if (r.left >= vpRight - 1) {{
              lo = mid + 1;
            }} else {{
              best = mid;
              hi = mid - 1;
            }}
          }}
        }} else {{
          while (lo <= hi) {{
            const mid = (lo + hi) >> 1;
            const r = measureCharRect(range, segments, mid);
            if (r.bottom <= vpTop + 1) {{
              lo = mid + 1;
            }} else {{
              best = mid;
              hi = mid - 1;
            }}
          }}
        }}

        while (best < total && /\s/.test(fullText[best] || "")) {{
          best++;
        }}
        if (best >= total) best = 0;

        charOffset = best;
        const normalizedTail = fullText.slice(best).replace(/\s+/g, " ").trim();
        firstLineSnippet = Array.from(normalizedTail).slice(0, 24).join("") || null;
      }}
    }}
  }} else if (isKindleReaderHost) {{
    const readerEl = document.querySelector("#KindleReaderIFrame, #kindleReader_content, body");
    if (readerEl) {{
      const wm = String(window.getComputedStyle(readerEl).writingMode || "").toLowerCase();
      if (wm.includes("horizontal-tb")) direction = "horizontal-tb";
    }}
  }}

  let precision = "chapter-only";
  if (paragraphIndex != null && charOffset != null) {{
    precision = "first-line";
  }} else if (kindleLocation != null) {{
    precision = "kindle-location";
  }}

  return {{
    url: pageUrl,
    pageTitle,
    matchedPageId,
    restrictedMessage,
    identityKey,
    workIdFromSite,
    title: extractedTitle || (pageTitle || null),
    author: extractedAuthor,
    position: {{
      chapterId,
      chapterTitle,
      url: pageUrl,
      paragraphIndex,
      charOffset,
      firstLineSnippet,
      kindleLocation,
      precision,
      direction,
      spreadMode,
      updatedAt: nowIso
    }}
  }};
}})()"##
    )
}

pub fn build_restore_js(provider_id: &str, position: &SourcePosition) -> String {
    let provider_literal = serde_json::to_string(provider_id).unwrap_or_else(|_| "\"\"".to_string());
    let position_literal = serde_json::to_string(position).unwrap_or_else(|_| "null".to_string());

    format!(
        r##"(async () => {{
  const PROVIDER_ID = {provider_literal};
  const POSITION = {position_literal} || {{}};
  const targetUrl = String(POSITION.url || (window.location && window.location.href) || "");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const deadline = Date.now() + 8000;

  const host = String((window.location && window.location.hostname) || "").toLowerCase();
  const isKindle = PROVIDER_ID === "kindle-jp" || host.endsWith("amazon.co.jp");

  if (isKindle) {{
    const savedLoc = POSITION.kindleLocation ? String(POSITION.kindleLocation).trim() : "";
    if (!savedLoc) {{
      return {{
        restored: true,
        method: "url-only",
        targetUrl,
        detail: "Opened Kindle reader URL (no saved Kindle Location)."
      }};
    }}

    const locDigitsMatch = savedLoc.match(/\d+/);
    const locNumber = locDigitsMatch ? locDigitsMatch[0] : savedLoc;

    while (Date.now() < deadline) {{
      let input = document.querySelector(
        "input[name*='location' i], input[placeholder*='Location' i], input[placeholder*='位置' i], input[aria-label*='Location' i], input[aria-label*='位置' i], #kindleReader_dialog_gotoField"
      );

      if (!input) {{
        const trigger = document.querySelector(
          "#kindleReader_button_goto, [aria-label*='Go to' i], [aria-label*='移動' i], [data-testid*='goto' i]"
        );
        if (trigger && typeof trigger.click === "function") {{
          trigger.click();
          await sleep(150);
          input = document.querySelector(
            "input[name*='location' i], input[placeholder*='Location' i], input[placeholder*='位置' i], input[aria-label*='Location' i], input[aria-label*='位置' i], #kindleReader_dialog_gotoField"
          );
        }}
      }}

      if (input) {{
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
        if (setter && setter.set) {{
          setter.set.call(input, locNumber);
        }} else {{
          input.value = locNumber;
        }}
        input.dispatchEvent(new Event("input", {{ bubbles: true }}));
        input.dispatchEvent(new Event("change", {{ bubbles: true }}));
        input.dispatchEvent(new KeyboardEvent("keydown", {{ key: "Enter", code: "Enter", keyCode: 13, bubbles: true }}));
        const submitBtn = document.querySelector(
          "#kindleReader_dialog_gotoSubmit, button[type='submit'], [data-testid*='goto-submit' i]"
        );
        if (submitBtn && typeof submitBtn.click === "function") {{
          submitBtn.click();
        }}
        return {{
          restored: true,
          method: "kindle-goto",
          targetUrl,
          detail: `Jumped to Kindle Location ${{locNumber}}.`
        }};
      }}

      if (document.readyState === "complete") {{
        break;
      }}
      await sleep(200);
    }}

    return {{
      restored: false,
      method: "manual-prompt",
      targetUrl,
      detail: `Kindle DOM did not expose Go-To-Location input; manually navigate to Location ${{savedLoc}}.`
    }};
  }}

  const containerSelectors = ["#acontent", ".chapter-content", "#nr1", "article", "main"];
  function findReadyContainer() {{
    const explicit = document.querySelector("#acontent p, #acontent img");
    if (explicit) return document.querySelector("#acontent");
    for (const sel of containerSelectors) {{
      const el = document.querySelector(sel);
      if (el && (el.querySelector("p, img") || (el.textContent || "").trim().length > 0)) {{
        return el;
      }}
    }}
    return null;
  }}

  let container = findReadyContainer();
  while (!container && Date.now() < deadline) {{
    await sleep(150);
    container = findReadyContainer();
  }}

  if (!container) {{
    return {{
      restored: false,
      method: "url-only",
      targetUrl,
      detail: "Timed out after 8s waiting for chapter body (#acontent p, #acontent img)."
    }};
  }}

  if (POSITION.paragraphIndex == null) {{
    return {{
      restored: true,
      method: "url-only",
      targetUrl,
      detail: "Chapter content ready (chapter-only position)."
    }};
  }}

  let paragraphs = Array.from(container.querySelectorAll("p")).filter((el) => {{
    if (el.closest("header, footer, nav, #atitle, .chapter-title, h1, h2, h3")) return false;
    return Boolean((el.textContent || "").trim());
  }});
  if (paragraphs.length === 0) {{
    paragraphs = Array.from(container.querySelectorAll("div.p, .content-line")).filter((el) => Boolean((el.textContent || "").trim()));
  }}
  if (paragraphs.length === 0 && (container.textContent || "").trim()) {{
    paragraphs = [container];
  }}

  if (paragraphs.length === 0) {{
    return {{
      restored: false,
      method: "url-only",
      targetUrl,
      detail: "Chapter container has no non-empty body paragraphs to restore."
    }};
  }}

  const clampedIdx = Math.max(0, Math.min(paragraphs.length - 1, Number(POSITION.paragraphIndex) || 0));
  const targetPara = paragraphs[clampedIdx];
  const requestedChar = Math.max(0, Number(POSITION.charOffset) || 0);

  const walker = document.createTreeWalker(targetPara, NodeFilter.SHOW_TEXT);
  const segments = [];
  let totalChars = 0;
  let node;
  while ((node = walker.nextNode())) {{
    const len = node.data ? node.data.length : 0;
    if (len > 0) {{
      segments.push({{ node, start: totalChars, end: totalChars + len }});
      totalChars += len;
    }}
  }}

  let targetRect = null;
  let resolvedOffset = 0;
  if (segments.length > 0 && totalChars > 0) {{
    resolvedOffset = Math.min(totalChars - 1, requestedChar);
    let chosenSeg = segments[segments.length - 1];
    for (const seg of segments) {{
      if (resolvedOffset >= seg.start && resolvedOffset < seg.end) {{
        chosenSeg = seg;
        break;
      }}
    }}
    const localOffset = Math.max(0, Math.min(chosenSeg.node.data.length - 1, resolvedOffset - chosenSeg.start));
    const range = document.createRange();
    range.setStart(chosenSeg.node, localOffset);
    range.setEnd(chosenSeg.node, Math.min(chosenSeg.node.data.length, localOffset + 1));
    targetRect = range.getBoundingClientRect();
  }}

  if (!targetRect || (targetRect.width === 0 && targetRect.height === 0)) {{
    targetRect = targetPara.getBoundingClientRect();
  }}

  const cs = window.getComputedStyle(container);
  const rootCs = window.getComputedStyle(document.documentElement);
  const wm = String((cs && cs.writingMode) || (rootCs && rootCs.writingMode) || "horizontal-tb").toLowerCase();
  const isVerticalRl = wm.includes("vertical-rl");

  function findScrollableAncestor(el) {{
    let cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {{
      const style = window.getComputedStyle(cur);
      if (isVerticalRl) {{
        if ((style.overflowX === "auto" || style.overflowX === "scroll") && cur.scrollWidth > cur.clientWidth + 2) {{
          return cur;
        }}
      }} else {{
        if ((style.overflowY === "auto" || style.overflowY === "scroll") && cur.scrollHeight > cur.clientHeight + 2) {{
          return cur;
        }}
      }}
      cur = cur.parentElement;
    }}
    return null;
  }}

  const scrollContainer = findScrollableAncestor(container);
  if (isVerticalRl) {{
    const edgeRight = scrollContainer
      ? scrollContainer.getBoundingClientRect().right
      : (window.innerWidth || document.documentElement.clientWidth || 1024);
    const deltaX = targetRect.right - edgeRight;
    if (scrollContainer) {{
      scrollContainer.scrollLeft += deltaX;
    }} else {{
      window.scrollBy(deltaX, 0);
    }}
  }} else {{
    const edgeTop = scrollContainer ? scrollContainer.getBoundingClientRect().top : 0;
    const deltaY = targetRect.top - edgeTop;
    if (scrollContainer) {{
      scrollContainer.scrollTop += deltaY;
    }} else {{
      window.scrollBy(0, deltaY);
    }}
  }}

  return {{
    restored: true,
    method: "first-line-dom",
    targetUrl,
    detail: `Restored first-line anchor at paragraph ${{clampedIdx}}, char ${{resolvedOffset}} (${{isVerticalRl ? "vertical-rl" : "horizontal-tb"}}).`
  }};
}})()"##
    )
}

pub fn parse_probe_result(raw_json: &str) -> Result<ProbeResult, CoreError> {
    if let Ok(direct) = serde_json::from_str::<ProbeResult>(raw_json) {
        return Ok(direct);
    }
    let inner: String = serde_json::from_str(raw_json)?;
    Ok(serde_json::from_str::<ProbeResult>(&inner)?)
}

pub fn parse_restore_outcome(raw_json: &str) -> Result<RestoreOutcome, CoreError> {
    if let Ok(direct) = serde_json::from_str::<RestoreOutcome>(raw_json) {
        return Ok(direct);
    }
    let inner: String = serde_json::from_str(raw_json)?;
    Ok(serde_json::from_str::<RestoreOutcome>(&inner)?)
}
