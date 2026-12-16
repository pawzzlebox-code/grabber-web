#!/usr/bin/env python3
"""
Long-running yt-dlp worker. Imports yt_dlp once at boot and then handles
JSON commands over stdin/stdout. Eliminates the ~500-1000ms Python
interpreter + extractor-load cost on each download.

Protocol (JSON per line):
  in:  {"type":"download","job_id":"...","url":"...","format":"...",
         "outtmpl":"...","proxy":"...","cookies":"...",
         "playlist_items":"...","no_playlist":true}
  in:  {"type":"ping"}
  out: {"type":"ready"}                                         # on boot
  out: {"type":"status","job_id":"...","message":"..."}
  out: {"type":"progress","job_id":"...","percent":12.5,
        "speed_bps":5242880,"eta":30,"total_bytes":123456}
  out: {"type":"done","job_id":"...","filepath":"/tmp/..."}
  out: {"type":"error","job_id":"...","message":"..."}
  out: {"type":"pong"}
"""
import sys
import os
import json
import traceback
import ipaddress
import secrets
import socket

# Force UTF-8 to match the previous CLI env vars
os.environ.setdefault('PYTHONUTF8', '1')
os.environ.setdefault('PYTHONIOENCODING', 'utf-8')

from yt_dlp import YoutubeDL


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
    sys.stdout.flush()


class JobContext:
    def __init__(self, job_id):
        self.job_id = job_id
        self.final_filepath = None


def build_http_headers(cmd):
    """Optional per-request headers for direct media links.

    A CDN serving a raw .m3u8/.mp4 typically checks Referer (and sometimes
    Origin) against the page that embedded it. A browser sends those for free;
    a server-side fetch has to supply them explicitly or the CDN returns 403.
    Only headers the caller actually provided are set, so ordinary extractor
    downloads keep yt-dlp's own defaults.
    """
    headers = {}
    referer = (cmd.get('referer') or '').strip()
    if referer:
        headers['Referer'] = referer
        # Origin is the scheme+host of the referring page; some CDNs check it
        # instead of, or as well as, Referer.
        try:
            from urllib.parse import urlparse
            parts = urlparse(referer)
            if parts.scheme and parts.netloc:
                headers['Origin'] = f'{parts.scheme}://{parts.netloc}'
        except Exception:
            pass
    user_agent = (cmd.get('user_agent') or '').strip()
    if user_agent:
        headers['User-Agent'] = user_agent
    return headers


def make_progress_hook(ctx):
    def hook(d):
        status = d.get('status')
        if status == 'downloading':
            total = d.get('total_bytes') or d.get('total_bytes_estimate') or 0
            downloaded = d.get('downloaded_bytes') or 0
            percent = (downloaded / total * 100) if total else 0
            emit({
                'type': 'progress',
                'job_id': ctx.job_id,
                'percent': round(percent, 2),
                'speed_bps': d.get('speed') or 0,
                'eta': d.get('eta') or 0,
                'total_bytes': total,
                'downloaded_bytes': downloaded,
            })
        elif status == 'finished':
            # Download done, may still have post-processing (merge, fixup)
            emit({
                'type': 'status',
                'job_id': ctx.job_id,
                'message': 'Merging...',
            })
        elif status == 'error':
            emit({
                'type': 'status',
                'job_id': ctx.job_id,
                'message': 'Download error',
            })
    return hook


def make_post_hook(ctx):
    def hook(filename):
        # post_hooks fires after all post-processors finish. The argument is
        # the final filepath of the moved file.
        ctx.final_filepath = filename
    return hook


DEFAULT_MAX_FILESIZE = int(os.environ.get('MAX_FILESIZE_BYTES', str(500 * 1024 * 1024)))
DEFAULT_MAX_DURATION = int(os.environ.get('MAX_DURATION_SEC', '2700'))


def _build_self_networks():
    nets = [
        ipaddress.ip_network('100.64.0.0/10'),
        ipaddress.ip_network('198.18.0.0/15'),
        ipaddress.ip_network('64:ff9b:1::/48'),
        ipaddress.ip_network('100::/64'),
        ipaddress.ip_network('2001::/32'),
        ipaddress.ip_network('2001:2::/48'),
        ipaddress.ip_network('2001:db8::/32'),
    ]
    for env_name in ('SELF_IPV4', 'SELF_IP_CIDRS', 'IPV6_ROTATE_PREFIX', 'DOCKER_IPV6_SUBNET'):
        raw = (os.environ.get(env_name) or '').strip()
        if not raw:
            continue
        for part in raw.split(','):
            part = part.strip()
            if not part:
                continue
            try:
                nets.append(ipaddress.ip_network(part, strict=False))
            except Exception:
                pass
    return tuple(nets)


def _is_blocked_worker_ip(addr_str, port=None):
    clean = str(addr_str).strip().strip('[]').split('%')[0]
    try:
        ip_obj = ipaddress.ip_address(clean)
    except Exception:
        return True

    # Allow bgutil-pot PO-token sidecar strictly on TCP port 4416
    try:
        p_num = int(port) if port is not None else 0
    except Exception:
        p_num = 0
    if p_num == 4416:
        pot_allowed = {'127.0.0.1', '::1'}
        web_v6 = (os.environ.get('DOCKER_WEB_IPV6') or '').strip()
        if web_v6:
            try:
                pot_allowed.add(str(ipaddress.ip_address(web_v6)))
            except Exception:
                pass
        if str(ip_obj) in pot_allowed:
            return False

    if isinstance(ip_obj, ipaddress.IPv6Address):
        if ip_obj.ipv4_mapped is not None:
            return _is_blocked_worker_ip(str(ip_obj.ipv4_mapped), 0)
        if ip_obj.sixtofour is not None:
            return _is_blocked_worker_ip(str(ip_obj.sixtofour), 0)
        raw_b = ip_obj.packed
        # NAT64 well-known 64:ff9b::/96 and SIIT ::ffff:0:0:0/96
        if raw_b[:12] == b'\x00\x64\xff\x9b' + (b'\x00' * 8) or raw_b[:12] == (b'\x00' * 8) + b'\xff\xff\x00\x00':
            embedded_v4 = str(ipaddress.IPv4Address(raw_b[12:16]))
            return _is_blocked_worker_ip(embedded_v4, 0)

    if (
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
        or not ip_obj.is_global
    ):
        return True

    for net in _build_self_networks():
        if ip_obj.version == net.version and ip_obj in net:
            return True
    return False


def install_ssrf_socket_guard():
    """Application-layer defense-in-depth complementing the container UID-1000 kernel egress filter."""
    orig_getaddrinfo = socket.getaddrinfo

    def guarded_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
        h_str = host.decode('utf-8', 'ignore') if isinstance(host, bytes) else str(host or '')
        h_low = h_str.strip().lower().rstrip('.')
        if h_low in ('localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback', 'metadata.google.internal', 'metadata'):
            if str(port) != '4416':
                raise socket.gaierror(socket.EAI_FAIL, 'Blocked internal hostname')
        results = orig_getaddrinfo(host, port, family, type, proto, flags)
        for entry in results:
            sockaddr = entry[4]
            addr = sockaddr[0] if sockaddr else ''
            if _is_blocked_worker_ip(addr, port):
                raise socket.gaierror(socket.EAI_FAIL, 'Blocked non-public address')
        return results

    socket.getaddrinfo = guarded_getaddrinfo


def pick_source_address(prefix_str=None):
    """Pick a random IPv6 address from IPV6_ROTATE_PREFIX (e.g. a routed /64).

    When host_bits >= 2 (e.g. /64), pins the highest host bit to 1 so picked
    addresses always land in the upper half-subnet (e.g. :8000::/65) routed into
    the container namespace, avoiding any collision with host ::1 or bridge IPs.
    Returns None when unconfigured or invalid.
    """
    raw = (prefix_str if prefix_str is not None else os.environ.get('IPV6_ROTATE_PREFIX', '')).strip()
    if not raw:
        return None
    try:
        net = ipaddress.IPv6Network(raw, strict=False)
        host_bits = 128 - net.prefixlen
        if host_bits <= 0:
            return str(net.network_address)
        if host_bits >= 2:
            low = secrets.randbits(host_bits - 1) or 1
            host = (1 << (host_bits - 1)) | low
        else:
            host = secrets.randbits(host_bits) or 1
        return str(ipaddress.IPv6Address(int(net.network_address) | host))
    except Exception:
        return None


def host_supports_ipv6(url):
    """Return True if the URL's hostname resolves at least one AF_INET6 (AAAA) record.

    Prevents binding an IPv6 source_address against IPv4-only hosts (e.g. TikTok
    / Akamai IPv4 POPs), which would fail in curl_cffi with CURLE_INTERFACE_FAILED (45).
    """
    try:
        from urllib.parse import urlparse
        host = (urlparse(url).hostname or '').strip()
        if not host:
            return False
        infos = socket.getaddrinfo(host, 443, socket.AF_INET6, socket.SOCK_STREAM)
        return bool(infos)
    except Exception:
        return False


def is_ipv6_bind_mismatch(err):
    """Detect mid-extraction redirect from a dual-stack page to an IPv4-only CDN."""
    msg = str(err).lower()
    return any(s in msg for s in (
        'could not bind to',
        'curl: (45)',
        'cannot assign requested address',
        'address family not supported',
        'network is unreachable',
    ))


def is_youtube_url(url):
    try:
        from urllib.parse import urlparse
        h = (urlparse(url).hostname or '').lower()
        if h.startswith('www.'):
            h = h[4:]
        return h in ('youtube.com', 'youtu.be', 'm.youtube.com', 'music.youtube.com') or h.endswith('.youtube.com')
    except Exception:
        return False


def is_twitter_url(url):
    try:
        from urllib.parse import urlparse
        h = (urlparse(url).hostname or '').lower()
        for prefix in ('www.', 'mobile.', 'm.'):
            if h.startswith(prefix):
                h = h[len(prefix):]
        return h in ('x.com', 'twitter.com', 't.co')
    except Exception:
        return False


def resolve_pot_base_url(base_url, source_address=None):
    """Ensure bgutil-pot sidecar URL uses an IPv6 literal when source_address is IPv6.

    bgutil-ytdlp-pot-provider uses yt-dlp's own HTTP stack (which binds
    opts['source_address']) to query /ping and /get_pot. Binding an AF_INET6
    source_address against an IPv4 A record fails; resolving the sidecar's AAAA
    address guarantees AF_INET6 -> AF_INET6 connectivity on dual-stack Docker bridges.
    """
    base = (base_url or '').strip()
    if not base or not source_address or ':' not in source_address:
        return base
    try:
        from urllib.parse import urlparse, urlunparse
        parsed = urlparse(base)
        host = parsed.hostname
        if not host or ':' in host:
            return base
        port = parsed.port or (443 if parsed.scheme == 'https' else 80)
        infos = socket.getaddrinfo(host, port, socket.AF_INET6, socket.SOCK_STREAM)
        if not infos:
            return base
        ipv6_addr = infos[0][4][0]
        netloc = f'[{ipv6_addr}]:{parsed.port}' if parsed.port else f'[{ipv6_addr}]'
        return urlunparse((parsed.scheme, netloc, parsed.path, parsed.params, parsed.query, parsed.fragment))
    except Exception:
        return base


def build_extractor_args(pot_base_url=None, source_address=None):
    """Configure bgutil-ytdlp-pot-provider + webpo-capable YouTube client when BGUTIL_POT_BASE_URL is set."""
    raw = pot_base_url if pot_base_url is not None else os.environ.get('BGUTIL_POT_BASE_URL', '')
    base = resolve_pot_base_url(raw, source_address)
    if not base:
        return {}
    return {
        'youtubepot-bgutilhttp': {'base_url': [base]},
        'youtube': {
            'player_client': ['default', 'mweb'],
            'fetch_pot': ['auto'],
        },
    }


def make_match_filter(max_duration):
    """Reject live streams and overly long videos before any bytes download (BUG-10)."""
    def _filter(info, *, incomplete=False):
        if info.get('is_live') or info.get('live_status') in ('is_live', 'is_upcoming'):
            return 'Live streams are not supported.'
        duration = info.get('duration')
        if duration and max_duration and duration > max_duration:
            mins = max(1, int(round(max_duration / 60)))
            return f'Video exceeds the {mins}-minute duration limit.'
        return None
    return _filter


def run_download(cmd):
    ctx = JobContext(cmd['job_id'])
    # Fake Chrome's TLS/HTTP/2 fingerprint via curl-cffi when available.
    # Bypasses sites that 410-block yt-dlp's stock urllib fingerprint
    # (Pornhub etc.). Silently no-ops if curl-cffi isn't installed.
    impersonate = None
    try:
        from yt_dlp.networking.impersonate import ImpersonateTarget
        impersonate = ImpersonateTarget(client='chrome')
    except Exception:
        pass

    opts = {
        'outtmpl': {'default': cmd['outtmpl']},
        'format': cmd.get('format') or 'bestvideo*+bestaudio/best',
        # Prefer H.264 video + AAC audio when the site offers them (YouTube
        # keeps H.264 copies of everything up to 1080p). H.264+AAC needs NO
        # client-side transcode for iOS Photos — the 10+ minute WebCodecs
        # re-encode simply never runs. This is a soft preference, not a
        # filter: sites without H.264 fall back to their best codec exactly
        # as before. Composes with the height caps in the format strings.
        #
        # 'res' MUST come first. Without it these codec preferences outrank
        # resolution, and since YouTube's itag 18 (360p progressive) is the
        # only stream that is BOTH h264 and aac, it beat every high-res
        # video-only format: picking "Best" on a 4K video silently returned
        # 360p. Resolution decides first; codec only breaks ties within the
        # same resolution.
        'format_sort': ['res', 'vcodec:h264', 'acodec:aac'],
        'noplaylist': cmd.get('no_playlist', True),
        # Keep going when an individual item in a multi-item extraction fails.
        # Pages scraped by the generic extractor (Snapchat shares especially)
        # expose several media URLs, some of which yt-dlp refuses on sight
        # ("The extracted extension ('IRZXSOY') is unusual"). Without this the
        # first junk entry aborted the whole job even though the real video
        # sat right behind it. The existence check after the download keeps
        # this from turning a total failure into a silent success.
        'ignoreerrors': 'only_download',
        'check_formats': False,
        'updatetime': False,
        # Droplet now has 1GB RAM (~490MB free). Download 4 fragments in
        # parallel with 4MB chunks — much faster on HLS/DASH (hides per-fragment
        # latency) while staying well within memory. We previously had to
        # serialize to 1 fragment on the 512MB box because 8 concurrent
        # curl_cffi(+SOCKS5) fetches under memory pressure corrupted the heap
        # (SIGABRT). 4 is a safe middle ground; the proxy-heavy crash path is
        # also avoided now that flaky sites bypass the proxy entirely.
        'concurrent_fragment_downloads': 6,
        'http_chunk_size': 10 * 1024 * 1024,
        'retries': 3,
        'fragment_retries': 5,
        'quiet': True,
        # Suppress yt-dlp's built-in "[download] 45%..." progress bar. It was
        # being written to the worker's stdout and concatenated onto our JSON
        # protocol lines, so every progress message failed to parse ("bad
        # line") on the Node side. We report progress via progress_hooks only.
        'noprogress': True,
        'no_warnings': False,
        'progress_hooks': [make_progress_hook(ctx)],
        'post_hooks': [make_post_hook(ctx)],
        # Enable YouTube's signature/n challenge solver only on YouTube URLs.
        'max_filesize': int(cmd.get('max_filesize') or DEFAULT_MAX_FILESIZE),
        'match_filter': make_match_filter(int(cmd.get('max_duration') or DEFAULT_MAX_DURATION)),
        # NOTE: we deliberately do NOT pin player_client. yt-dlp's default set
        # (android_sdkless,web,web_safari) is already the fastest combo that
        # yields downloadable formats without a PO token — benchmarks showed
        # pinning to tv/web_safari was slower or broke downloadability.
    }
    yt = is_youtube_url(cmd.get('url') or '')
    tw = is_twitter_url(cmd.get('url') or '')
    if yt:
        opts['remote_components'] = ['ejs:github']
    if impersonate is not None and not yt and not tw:
        opts['impersonate'] = impersonate
    # Audio-only: ask yt-dlp to extract to MP3 so apps like CapCut (which
    # rejects webm/opus / m4a/AAC-LC raw streams) can import the file.
    if cmd.get('audio_only'):
        opts['postprocessors'] = [{
            'key': 'FFmpegExtractAudio',
            'preferredcodec': 'mp3',
            'preferredquality': '192',
        }]
    if cmd.get('playlist_items'):
        opts['playlist_items'] = str(cmd['playlist_items'])
    src_ip = None
    if cmd.get('proxy'):
        opts['proxy'] = cmd['proxy']
    elif host_supports_ipv6(cmd.get('url') or ''):
        src_ip = pick_source_address()
        if src_ip:
            opts['source_address'] = src_ip
    if yt:
        ext_args = build_extractor_args(source_address=src_ip)
        if ext_args:
            opts['extractor_args'] = ext_args
    # Direct media links (.m3u8/.mp4 pasted straight in) usually sit behind a
    # CDN that only answers requests carrying the referring page's headers.
    # A browser sends those automatically; a server fetch has to be told.
    hdrs = build_http_headers(cmd)
    if hdrs:
        opts['http_headers'] = hdrs

    emit({'type': 'status', 'job_id': ctx.job_id, 'message': 'Extracting...'})

    def _exec_download(active_opts):
        ctx.final_filepath = None
        with YoutubeDL(active_opts) as ydl:
            errors = []
            report_error = ydl.report_error

            def remember_error(message, *args, **kwargs):
                errors.append(str(message))
                return report_error(message, *args, **kwargs)

            ydl.report_error = remember_error
            info = ydl.extract_info(cmd['url'], download=True)
            filepath = ctx.final_filepath
            if not filepath:
                requested = (info or {}).get('requested_downloads') or []
                if requested:
                    filepath = requested[0].get('filepath') or requested[0].get('_filename')
            if not filepath and info:
                filepath = ydl.prepare_filename(info)
            if not filepath or not os.path.exists(filepath):
                if errors:
                    if active_opts.get('source_address') and any(is_ipv6_bind_mismatch(e) for e in errors):
                        raise RuntimeError(errors[-1])
                    raise Exception(errors[-1].split(' Use --cookies')[0].strip())
                raise Exception('yt-dlp produced no downloadable file for this URL')
            return filepath

    try:
        filepath = _exec_download(opts)
    except Exception as e:
        if opts.get('source_address') and is_ipv6_bind_mismatch(e):
            retry_opts = dict(opts)
            retry_opts.pop('source_address', None)
            if yt:
                ext_args = build_extractor_args(source_address=None)
                if ext_args:
                    retry_opts['extractor_args'] = ext_args
            filepath = _exec_download(retry_opts)
        else:
            raise
    emit({'type': 'done', 'job_id': ctx.job_id, 'filepath': filepath})


def run_extract_info(cmd):
    """Metadata-only extraction (no download). Runs in the warm worker so it
    skips the ~0.5-1.5s cold Python+extractor load a fresh CLI spawn pays."""
    url = cmd.get('url') or ''
    yt = is_youtube_url(url)
    tw = is_twitter_url(url)

    impersonate = None
    if not yt and not tw:
        try:
            from yt_dlp.networking.impersonate import ImpersonateTarget
            impersonate = ImpersonateTarget(client='chrome')
        except Exception:
            pass

    opts = {
        'noplaylist': cmd.get('no_playlist', True),
        'check_formats': False,
        'skip_download': True,
        'quiet': True,
        'no_warnings': True,
        # No player_client pin — default set is fastest (see run_download note).
    }
    if yt:
        opts['remote_components'] = ['ejs:github']
    if impersonate is not None:
        opts['impersonate'] = impersonate
    src_ip = None
    if cmd.get('proxy'):
        opts['proxy'] = cmd['proxy']
    elif host_supports_ipv6(url):
        src_ip = pick_source_address()
        if src_ip:
            opts['source_address'] = src_ip
    if yt:
        ext_args = build_extractor_args(source_address=src_ip)
        if ext_args:
            opts['extractor_args'] = ext_args
    hdrs = build_http_headers(cmd)
    if hdrs:
        opts['http_headers'] = hdrs

    def _exec_info(active_opts):
        with YoutubeDL(active_opts) as ydl:
            raw_info = ydl.extract_info(cmd['url'], download=False)
            return ydl.sanitize_info(raw_info)

    try:
        info = _exec_info(opts)
    except Exception as e:
        if opts.get('source_address') and is_ipv6_bind_mismatch(e):
            retry_opts = dict(opts)
            retry_opts.pop('source_address', None)
            if yt:
                ext_args = build_extractor_args(source_address=None)
                if ext_args:
                    retry_opts['extractor_args'] = ext_args
            info = _exec_info(retry_opts)
        else:
            raise
    emit({'type': 'info', 'job_id': cmd.get('job_id'), 'info': info})


def main():
    install_ssrf_socket_guard()
    emit({'type': 'ready'})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except Exception as e:
            emit({'type': 'error', 'job_id': None, 'message': f'bad json: {e}'})
            continue
        ctype = cmd.get('type')
        if ctype == 'download':
            try:
                run_download(cmd)
            except Exception as e:
                emit({
                    'type': 'error',
                    'job_id': cmd.get('job_id'),
                    'message': str(e),
                    'traceback': traceback.format_exc(),
                })
        elif ctype == 'extract_info':
            try:
                run_extract_info(cmd)
            except Exception as e:
                emit({
                    'type': 'error',
                    'job_id': cmd.get('job_id'),
                    'message': str(e),
                    'traceback': traceback.format_exc(),
                })
        elif ctype == 'ping':
            emit({'type': 'pong'})
        else:
            emit({'type': 'error', 'job_id': cmd.get('job_id'), 'message': f'unknown type: {ctype}'})


if __name__ == '__main__':
    main()
