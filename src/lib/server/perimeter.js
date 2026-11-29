// ===================================================================
// Unified Fleet Bot & Exploit-Path Perimeter Guard (Arachne + Cryptkeeper)
// ===================================================================
// Gold-tier search engines, social link unfurlers, AI search citation agents,
// payment webhooks, and diagnostic tools are checked FIRST and never blocked.

export const GOLD_TIER_BOT_RE =
  /googlebot|google-inspectiontool|storebot-google|bingbot|msnbot|applebot(?!-extended)|duckduckbot|kagi|teclis|marginalia|qwant|mojeek|seznam|naver|yeti|brave|yandexbot|facebookexternalhit|facebot|meta-externalfetcher|twitterbot|discordbot|slackbot|telegrambot|whatsapp|linkedinbot|pinterest|redditbot|bluesky|cardyb|mastodon|pleroma|misskey|signal|embedly|iframely|oembed|skypeuripreview|snapchat|bingpreview|vkshare|oai-searchbot|chatgpt-user|perplexitybot|perplexity-user|claude-searchbot|claude-user|duckassistbot|mistralai-user|indexnow|chrome-lighthouse|pagespeed|playwright|curl|square|stripe/i;

export const BAD_BOT_RE =
  /gptbot|claudebot|anthropic-ai|claude-web|ccbot|bytespider|google-extended|applebot-extended|meta-externalagent|facebookbot|amazonbot|amzn-searchbot|diffbot|omgili|cohere-ai|cohere-training-data-crawler|mistralai-training|youbot|ai2bot|imagesiftbot|webzio|timpibot|kangaroo bot|pangubot|img2dataset|kimibot|awariobot|awariosmartbot|awariorssbot|velenpublicwebcrawler|turnitinbot|magpie-crawler|ahrefsbot|ahrefssiteaudit|semrushbot|mj12bot|dotbot|blexbot|dataforseobot|serpstatbot|barkrowler|seekportbot|zoominfobot|mauibot|megaindex|petalbot|baiduspider|sogou|yisouspider|rogerbot|seobilitybot|httrack|webcopier|sitesnagger|teleport|webzip|webstripper|scrapy|zgrab|masscan|nuclei|nikto|sqlmap|wpscan|dirbuster|gobuster|feroxbuster|ffuf|acunetix|nessus|openvas|nmap|censys|shodan|l9explore|l9tcpid/i;

export const EXPLOIT_PROBE_RE =
  /^\/(?:wp-admin|wp-login|wp-content|wp-includes|xmlrpc\.php|wp-json|wordpress|phpmyadmin|pma|adminer|cgi-bin|boaform|vendor\/phpunit|actuator|solr|telescope|elfinder|fckeditor|\.(?:env|git|svn|hg|aws|ssh|htaccess|htpasswd|ds_store))|\.(?:php|phtml|asp|aspx|jsp|jspx|cgi|sql|bak|old|orig|swp)$/i;

export const UA_EXEMPT_PATH_RE =
  /^\/(?:robots\.txt|sitemap\.xml|\.well-known\/|api\/(?:[^/]+\/)?webhook(?:\/|$))/i;

/**
 * Inspect an incoming request before SSR/API execution.
 * Returns a short-circuit Response (404 for exploit probes, 403 for bad bots),
 * or null to let normal request handling proceed.
 *
 * @param {import('@sveltejs/kit').RequestEvent} event
 * @param {(response: Response) => void} [applySecurityHeaders]
 * @returns {Response | null}
 */
export function checkPerimeter(event, applySecurityHeaders) {
  const pathname = event.url.pathname;

  if (EXPLOIT_PROBE_RE.test(pathname)) {
    const response = new Response("Not Found", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
    if (applySecurityHeaders) applySecurityHeaders(response);
    return response;
  }

  if (!UA_EXEMPT_PATH_RE.test(pathname)) {
    const ua = event.request.headers.get("user-agent") || "";
    if (ua && !GOLD_TIER_BOT_RE.test(ua) && BAD_BOT_RE.test(ua)) {
      const response = new Response("Forbidden", {
        status: 403,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Robots-Tag": "noindex, nofollow",
        },
      });
      if (applySecurityHeaders) applySecurityHeaders(response);
      return response;
    }
  }

  return null;
}
