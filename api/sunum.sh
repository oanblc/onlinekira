#!/bin/bash
# Sunum başlatıcı: gerçek PostgreSQL + API (4000) + Expo. Kullanım: ./sunum.sh [--reset]
# --reset: veriyi temiz demo haline döndürür (sunumdan önce önerilir).
API="$HOME/Developer/anahtar-api"; APP="$HOME/Developer/anahtar-app"
if ! curl -s -m 2 localhost:4000/health | grep -q '"ok":true'; then
  echo "API başlatılıyor…"; (cd "$API" && nohup npm run dev > "$API/api.log" 2>&1 &)
  for i in $(seq 1 60); do curl -s -m 1 localhost:4000/health | grep -q '"ok":true' && break; sleep 1; done
fi
curl -s -m 2 localhost:4000/health | grep -q '"ok":true' || { echo "API açılamadı, bkz. $API/api.log"; exit 1; }
[ "$1" = "--reset" ] && (cd "$API" && npm run db:reset 2>&1 | tail -1)
IP=$(ipconfig getifaddr en0)
echo; echo "API hazır:  http://$IP:4000   (telefon aynı Wi-Fi'de olmalı)"
echo "Demo kodu: 123456 · Elif (kiracı) 05320000021 · Mehmet (ev sahibi) …47 · Deniz (danışman) …142"
echo "Uygulama: Expo QR'ı telefonla okutun; simülatör için 'i'.  (EXPO_PUBLIC_API_URL ile adres elle verilebilir)"; echo
cd "$APP" && exec npx expo start
