#!/usr/bin/env python3
"""Migration geri dönüş notu kapısı (docs/88-MIGRATION-ILERI-DUZELTME.md).

`supabase/migrations/*.sql` altındaki HER dosyanın
`docs/migration-geri-donus-notlari.v1.json` içinde, zorunlu alanları dolu bir
girdisi olmalıdır. Notu olmayan (ya da dosyası olmayan, yinelenen, eksik alanlı)
girdi kırmızıdır. Yalnız Python standart kitaplığı; ağ yok.

Kullanım: python3 -I tools/check_migration_notes.py [--root <depo-kökü>]
Çıkış: 0 yeşil · 1 kırmızı.
"""
import argparse
import json
import sys
from pathlib import Path

NOTES_REL = Path("docs") / "migration-geri-donus-notlari.v1.json"
TEXT_FIELDS = ("ne_degisir", "geri_alma", "veri_kaybi_aciklama",
               "uygulamalara_etkisi")
RISK_VALUES = ("var", "yok")


def check(root):
    errors = []
    mig_dir = root / "supabase" / "migrations"
    files = sorted(p.name for p in mig_dir.glob("*.sql")) if mig_dir.is_dir() else []
    if not files:
        errors.append(f"{mig_dir}: hiç migration bulunamadı (sessiz yeşil yok)")
    notes_path = root / NOTES_REL
    if not notes_path.is_file():
        errors.append(f"{NOTES_REL}: not dosyası yok")
        return files, errors
    try:
        data = json.loads(notes_path.read_text(encoding="utf-8"))
        entries = data["migrations"]
        if not isinstance(entries, list):
            raise TypeError("migrations liste değil")
    except (ValueError, KeyError, TypeError) as exc:
        errors.append(f"{NOTES_REL}: okunamadı ({exc})")
        return files, errors

    seen = {}
    for i, e in enumerate(entries):
        name = e.get("dosya") if isinstance(e, dict) else None
        if not isinstance(name, str) or not name:
            errors.append(f"{NOTES_REL}: girdi #{i} 'dosya' alanı yok")
            continue
        if name in seen:
            errors.append(f"{name}: notta yinelenen girdi")
        seen[name] = e
        if name not in files:
            errors.append(f"{name}: notta var, supabase/migrations altında dosya yok")
        for f in TEXT_FIELDS:
            v = e.get(f)
            if not isinstance(v, str) or not v.strip():
                errors.append(f"{name}: zorunlu alan '{f}' eksik ya da boş")
        if e.get("veri_kaybi_riski") not in RISK_VALUES:
            errors.append(f"{name}: 'veri_kaybi_riski' {RISK_VALUES} değerlerinden biri olmalı")
    for name in files:
        if name not in seen:
            errors.append(f"{name}: geri dönüş notu YOK ({NOTES_REL} içine girdi ekleyin)")
    return files, errors


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=str(Path(__file__).resolve().parents[1]))
    args = ap.parse_args()
    files, errors = check(Path(args.root))
    if errors:
        for e in errors:
            print("KIRMIZI:", e)
        print(f"KIRMIZI: migration notu kapısı geçmedi ({len(errors)} hata, {len(files)} migration)")
        return 1
    print(f"YEŞİL: {len(files)}/{len(files)} migration'ın geri dönüş notu tam")
    return 0


if __name__ == "__main__":
    sys.exit(main())
