#!/bin/sh
# Run inside the pinned Playwright image with writable /out and two tmpfs mounts.
set -eu
umask 022

stage=/stage
out=/out/guest-building.raw
image=/out/guest.raw
scratch=/image/guest.raw
chromium=/ms-playwright/chromium-1234/chrome-linux64/chrome
test -x /out/mymuse-guest-agent
test -r /out/mymuse-guest.service
test -x "$chromium"
test ! -e "$image"
test ! -e "$out"

tar --numeric-owner --one-file-system \
  --exclude=./stage --exclude=./out --exclude=./dev --exclude=./proc \
  --exclude=./sys --exclude=./run --exclude=./tmp \
  --exclude='./ms-playwright/chromium_headless_shell-*' --exclude='./ms-playwright/firefox-*' \
  --exclude='./ms-playwright/webkit-*' --exclude='./ms-playwright/ffmpeg-*' \
  --exclude='./usr/local/lib/node_modules' --exclude=./var/lib/apt/lists \
  --exclude=./var/cache/apt --exclude=./root/.cache --exclude=./root/.npm \
  --exclude=./etc/hosts --exclude=./etc/hostname --exclude=./etc/resolv.conf \
  -C / -cf - . | tar --numeric-owner -xf - -C "$stage"

mkdir -p "$stage"/dev "$stage"/proc "$stage"/sys "$stage"/run "$stage"/tmp "$stage"/var/tmp \
  "$stage"/etc/systemd/system/multi-user.target.wants "$stage"/var/lib/mymuse-guest/workspace
chmod 1777 "$stage"/tmp "$stage"/var/tmp
: > "$stage"/etc/machine-id
printf '%s\n' mymuse-guest > "$stage"/etc/hostname
printf '%s\n' '127.0.0.1 localhost' > "$stage"/etc/hosts
printf '%s\n' 'mymuse:x:2500:2500:MyMuse Guest:/var/lib/mymuse-guest:/bin/sh' >> "$stage"/etc/passwd
printf '%s\n' 'mymuse:x:2500:' >> "$stage"/etc/group
printf '%s\n' 'mymuse:!:20000:0:99999:7:::' >> "$stage"/etc/shadow
chown -R 2500:2500 "$stage"/var/lib/mymuse-guest
chmod 0700 "$stage"/var/lib/mymuse-guest "$stage"/var/lib/mymuse-guest/workspace
install -m 0755 /out/mymuse-guest-agent "$stage"/usr/local/bin/mymuse-guest-agent
ln -s "$chromium" "$stage"/usr/bin/chromium
install -m 0644 /out/mymuse-guest.service "$stage"/etc/systemd/system/mymuse-guest.service
ln -s ../mymuse-guest.service "$stage"/etc/systemd/system/multi-user.target.wants/mymuse-guest.service
ln -sf /usr/lib/systemd/system/multi-user.target "$stage"/etc/systemd/system/default.target

truncate -s 3222274048 "$scratch"
mke2fs -q -F -t ext4 -b 4096 -m 0 -E offset=1048576,lazy_itable_init=0,lazy_journal_init=0 \
  -d "$stage" "$scratch" 786176
# GPT leaves the filesystem at a 1 MiB offset and reserves backup metadata.
python3 - "$scratch" <<'GPT'
import struct
import sys
import uuid
import zlib

with open(sys.argv[1], "r+b") as disk:
    disk.seek(0, 2)
    sectors = disk.tell() // 512
    entries = bytearray(128 * 128)
    entries[:16] = uuid.UUID("0fc63daf-8483-4772-8e79-3d69d8477de4").bytes_le
    entries[16:32] = uuid.uuid4().bytes_le
    struct.pack_into("<QQQ", entries, 32, 2048, 6291455, 0)
    label = "mymuse-root".encode("utf-16-le")
    entries[56:56 + len(label)] = label
    entries_crc = zlib.crc32(entries)
    disk_guid = uuid.uuid4().bytes_le

    def header(current, alternate, partition_lba):
        data = bytearray(512)
        struct.pack_into("<8sIIIIQQQQ16sQIII", data, 0, b"EFI PART", 0x10000,
                         92, 0, 0, current, alternate, 34, sectors - 34,
                         disk_guid, partition_lba, 128, 128, entries_crc)
        struct.pack_into("<I", data, 16, zlib.crc32(data[:92]))
        return data

    mbr = bytearray(512)
    mbr[450] = 0xee
    struct.pack_into("<II", mbr, 454, 1, min(sectors - 1, 0xffffffff))
    mbr[510:] = bytes((0x55, 0xaa))
    disk.seek(0)
    disk.write(mbr)
    disk.write(header(1, sectors - 1, 2))
    disk.write(entries)
    disk.seek((sectors - 33) * 512)
    disk.write(entries)
    disk.write(header(sectors - 1, 1, sectors - 33))
GPT
dd if="$scratch" of="$out" bs=16M conv=sparse status=progress
sync -f "$out"
mv -- "$out" "$image"
