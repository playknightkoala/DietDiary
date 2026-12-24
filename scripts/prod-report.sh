#!/bin/sh
# 正式機弱點盤點回報：列出「實際在跑的容器」裡的版本資訊，供比對 CVE 資料庫。
#
# 用法（在部署主機的專案根目錄，也就是 docker-compose.yml 所在處）：
#   sh scripts/prod-report.sh > prod-report.txt 2>&1
# 然後把 prod-report.txt 的內容貼回來（或把檔案放進專案資料夾）。
#
# 只讀不寫：不重啟、不修改任何容器或檔案。
# 不含機敏資料：不輸出任何環境變數的值、金鑰、資料庫內容或使用者資料；
# 只輸出套件名稱與版本、image 建置時間、對外開放的 port，以及幾個功能開關的「有／無」。

COMPOSE="${COMPOSE:-docker compose}"

section() { printf '\n===== %s =====\n' "$1"; }
# 在某個 service 的容器內執行指令；容器沒在跑就略過
cid_of() { $COMPOSE ps -q "$1" 2>/dev/null | head -n 1; }
in_svc() { svc="$1"; shift; $COMPOSE exec -T "$svc" "$@" 2>&1; }

section "host"
date -u '+%Y-%m-%dT%H:%M:%SZ'
uname -srm
docker version --format 'docker client {{.Client.Version}} / server {{.Server.Version}}' 2>&1
$COMPOSE version --short 2>&1

section "source revision"
git rev-parse --short HEAD 2>&1
git describe --tags --always 2>&1
printf 'uncommitted files: %s\n' "$(git status --short 2>/dev/null | wc -l | tr -d ' ')"

section "containers (service / image / status / published ports)"
$COMPOSE ps -a --format 'table {{.Service}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}' 2>&1

for svc in backend frontend embedder; do
  cid="$(cid_of "$svc")"
  section "$svc: image"
  if [ -z "$cid" ]; then
    echo "not running"
    continue
  fi
  img="$(docker inspect --format '{{.Image}}' "$cid" 2>/dev/null)"
  printf 'image id: %s\n' "$img"
  printf 'image built: %s\n' "$(docker inspect --format '{{.Created}}' "$img" 2>/dev/null)"
  printf 'container started: %s\n' "$(docker inspect --format '{{.State.StartedAt}}' "$cid" 2>/dev/null)"

  section "$svc: os-release"
  in_svc "$svc" sh -c 'cat /etc/os-release; [ -f /etc/alpine-release ] && echo "ALPINE_RELEASE=$(cat /etc/alpine-release)"'

  section "$svc: system packages"
  # Alpine：apk；Debian：dpkg（輸出「來源套件 版本 二進位套件」）
  in_svc "$svc" sh -c 'if command -v apk >/dev/null 2>&1; then apk list --installed 2>/dev/null; elif command -v dpkg-query >/dev/null 2>&1; then dpkg-query -W -f="\${source:Package} \${Version} \${Package}\n"; else echo "no known package manager"; fi'
done

if [ -n "$(cid_of backend)" ]; then
  section "backend: runtime"
  in_svc backend node -e 'console.log(JSON.stringify(process.versions))'
  in_svc backend node -e 'console.log("app version", require("/app/package.json").version)'
  in_svc backend node -e 'try{const D=require("/app/node_modules/better-sqlite3");console.log("sqlite", new D(":memory:").prepare("select sqlite_version()").pluck().get())}catch(e){console.log("sqlite: n/a", e.message)}'
  in_svc backend node -e 'try{console.log("sharp", JSON.stringify(require("/app/node_modules/sharp").versions))}catch(e){console.log("sharp: n/a", e.message)}'

  section "backend: installed npm packages (name@version)"
  in_svc backend node -e 'const fs=require("fs"),p=require("path");const out=new Set();(function walk(d){let es;try{es=fs.readdirSync(d)}catch{return}for(const e of es){if(e.startsWith("."))continue;const f=p.join(d,e);if(e.startsWith("@")){walk(f);continue}try{const j=JSON.parse(fs.readFileSync(p.join(f,"package.json"),"utf8"));if(j.name&&j.version)out.add(j.name+"@"+j.version)}catch{}walk(p.join(f,"node_modules"))}})("/app/node_modules");console.log([...out].sort().join("\n"))'

  section "backend: feature switches (on/off only, no values)"
  in_svc backend node -e 'const e=process.env,on=k=>e[k]?"set":"not set";const plain=v=>/^[^\s<>()",;:@]+@[^\s<>()",;:@]+$/.test(v);const from=e.SMTP_FROM||e.SMTP_USER||"";console.log("LLM_TOKEN:",on("LLM_TOKEN"));console.log("TAVILY_API_KEY:",on("TAVILY_API_KEY"));console.log("AI_KB_ENABLED:",e.AI_KB_ENABLED==="true"?"true":"false");console.log("AI_EMBED_URL:",on("AI_EMBED_URL"));console.log("SMTP_USER/SMTP_PASS:",e.SMTP_USER&&e.SMTP_PASS?"set":"not set");console.log("mail sender is a plain address:",from?plain(from):"n/a (not set)");console.log("NODE_ENV:",e.NODE_ENV||"")'
fi

if [ -n "$(cid_of frontend)" ]; then
  section "frontend: nginx"
  in_svc frontend nginx -V
  section "frontend: api version as seen through the internal network"
  in_svc frontend sh -c 'wget -qO- -T 5 http://backend:3001/api/version 2>&1 || echo "backend not reachable"'
fi

if [ -n "$(cid_of embedder)" ]; then
  section "embedder: python packages"
  in_svc embedder python -V
  in_svc embedder python -m pip freeze --all
fi

section "end of report"
