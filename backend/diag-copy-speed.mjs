// Đo xem khâu nào làm việc copy video chậm. Chạy trên đúng máy bị chậm:
//
//   node backend/diag-copy-speed.mjs "F:\downloads\06_09_2026" "F:\profiles\acc01\videos"
//
// Tham số 1 = folder nguồn (nơi có video), tham số 2 = folder đích của profile.
// Script tách riêng 4 thứ hay bị gộp làm một khi nói "copy chậm":
//   - đọc từ ổ nguồn chậm            -> ổ nguồn yếu/lỗi, hoặc antivirus quét lúc đọc
//   - ghi xuống ổ đích chậm          -> ổ đích yếu, hoặc antivirus quét lúc ghi
//   - chỉ chậm khi ghi vào folder đích, còn ghi ra ổ hệ thống thì nhanh -> lỗi riêng ổ đích
//   - nguồn và đích CÙNG một ổ       -> lẽ ra chỉ cần đổi tên (tức thì) thay vì copy cả file
//
// Script có ghi file tạm vào folder đích để đo tốc độ ghi, và xoá ngay sau khi đo.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const SOURCE = process.argv[2];
const DEST = process.argv[3];
if (!SOURCE || !DEST) {
    console.error('Dùng: node backend/diag-copy-speed.mjs "<folder nguồn>" "<folder đích của profile>"');
    process.exit(1);
}

const MB = 1024 * 1024;
const WRITE_MB = Number(process.env.DIAG_WRITE_MB) || 64;   // lượng dữ liệu để đo tốc độ ghi
const READ_CAP_MB = Number(process.env.DIAG_READ_MB) || 512; // đọc tối đa bấy nhiêu của 1 video
const CHUNK = 4 * MB;

const secs = (startNs) => Number(process.hrtime.bigint() - startNs) / 1e9;
const rate = (bytes, s) => `${(bytes / MB / s).toFixed(1)} MB/s`;
const fmt = (bytes) => `${(bytes / MB).toFixed(1)} MB`;

// Trên Windows, stat().dev là serial của volume: trùng nhau nghĩa là cùng một ổ.
const volumeOf = (p) => {
    try {
        return String(fs.statSync(p).dev);
    } catch {
        return null;
    }
};

/** Video lớn nhất trong folder nguồn (chỉ nhìn 1 cấp, đủ để đo). */
const pickVideo = (dir) => {
    const exts = ['.mp4', '.mov', '.avi', '.mkv', '.webm'];
    let best = null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !exts.includes(path.extname(entry.name).toLowerCase())) continue;
        const full = path.join(dir, entry.name);
        const size = fs.statSync(full).size;
        if (!best || size > best.size) best = { full, size, name: entry.name };
    }
    return best;
};

const measureRead = (file, cap) => {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(CHUNK);
    let read = 0;
    const started = process.hrtime.bigint();
    try {
        for (;;) {
            const n = fs.readSync(fd, buf, 0, CHUNK, null);
            if (n === 0 || read >= cap) break;
            read += n;
        }
    } finally {
        fs.closeSync(fd);
    }
    return { bytes: read, seconds: secs(started) };
};

const measureWrite = (dir, megabytes) => {
    const file = path.join(dir, `.diag-copy-speed-${process.pid}.tmp`);
    const buf = Buffer.alloc(CHUNK, 7);
    const fd = fs.openSync(file, 'w');
    const started = process.hrtime.bigint();
    try {
        for (let written = 0; written < megabytes * MB; written += CHUNK) fs.writeSync(fd, buf);
        fs.fsyncSync(fd); // tính cả lúc dữ liệu thực sự xuống đĩa, không chỉ vào cache
    } finally {
        fs.closeSync(fd);
        try { fs.unlinkSync(file); } catch { /* đã xoá rồi */ }
    }
    return { bytes: megabytes * MB, seconds: secs(started) };
};

const measureCopy = (src, destDir, label) => {
    const dest = path.join(destDir, `.diag-copy-${process.pid}${path.extname(src)}`);
    const started = process.hrtime.bigint();
    try {
        fs.copyFileSync(src, dest);
        const seconds = secs(started);
        const bytes = fs.statSync(dest).size;
        return { label, bytes, seconds };
    } finally {
        try { fs.unlinkSync(dest); } catch { /* copy fail thì không có gì để xoá */ }
    }
};

const measureRename = (dir) => {
    const a = path.join(dir, `.diag-rename-${process.pid}.tmp`);
    const b = `${a}.moved`;
    fs.writeFileSync(a, Buffer.alloc(MB, 1));
    const started = process.hrtime.bigint();
    try {
        fs.renameSync(a, b);
        return secs(started);
    } finally {
        for (const f of [a, b]) {
            try { fs.unlinkSync(f); } catch { /* một trong hai không tồn tại */ }
        }
    }
};

const run = (label, fn) => {
    try {
        console.log(`  ${label.padEnd(34)} ${fn()}`);
    } catch (e) {
        console.log(`  ${label.padEnd(34)} FAIL  code=${e.code} ${e.message}`);
    }
};

console.log('nguồn :', JSON.stringify(SOURCE));
console.log('đích  :', JSON.stringify(DEST));

console.log('\n=== 1. Nguồn và đích có cùng một ổ không ===');
fs.mkdirSync(DEST, { recursive: true });
const srcVol = volumeOf(SOURCE);
const destVol = volumeOf(DEST);
console.log(`  volume nguồn=${srcVol} đích=${destVol}`);
if (srcVol && srcVol === destVol) {
    console.log('  => CÙNG MỘT Ổ. Copy ở đây là thừa: bật "Xóa video ở folder gốc sau khi phân phối"');
    console.log('     thì thao tác thành đổi tên (rename), gần như tức thì, không chép lại byte nào.');
    run('đổi tên 1 file 1 MB', () => `${(measureRename(DEST) * 1000).toFixed(1)} ms`);
} else {
    console.log('  => KHÁC Ổ. Bắt buộc phải chép byte, không tránh được.');
}

console.log('\n=== 2. Tốc độ đọc / ghi từng phía ===');
const video = pickVideo(SOURCE);
if (!video) {
    console.log(`  Không thấy video nào ngay trong ${SOURCE} (chỉ tìm 1 cấp) — bỏ qua phần đọc.`);
} else {
    console.log(`  file mẫu: ${video.name} (${fmt(video.size)})`);
    run('đọc từ ổ nguồn', () => {
        const r = measureRead(video.full, READ_CAP_MB * MB);
        // Nếu file vừa được ghi/đọc gần đây, Windows trả từ cache RAM và con số sẽ cao
        // vô lý (hàng nghìn MB/s). Lúc đó hãy chạy lại với một video chưa đụng tới.
        const cached = r.bytes / MB / r.seconds > 2000 ? '  <- nhiều khả năng đọc từ cache RAM, không phải từ đĩa' : '';
        return `${rate(r.bytes, r.seconds)}  (${fmt(r.bytes)} trong ${r.seconds.toFixed(1)}s)${cached}`;
    });
}
run(`ghi ${WRITE_MB} MB xuống folder đích`, () => {
    const w = measureWrite(DEST, WRITE_MB);
    return `${rate(w.bytes, w.seconds)}  (${w.seconds.toFixed(1)}s)`;
});
run(`ghi ${WRITE_MB} MB xuống ổ hệ thống`, () => {
    const w = measureWrite(os.tmpdir(), WRITE_MB);
    return `${rate(w.bytes, w.seconds)}  (${w.seconds.toFixed(1)}s)  <- mốc so sánh`;
});

if (video) {
    console.log('\n=== 3. Copy thật, đúng như lúc phân phối ===');
    run('copy nguồn -> folder đích', () => {
        const c = measureCopy(video.full, DEST);
        return `${rate(c.bytes, c.seconds)}  (${fmt(c.bytes)} trong ${c.seconds.toFixed(1)}s)`;
    });
    run('copy nguồn -> ổ hệ thống', () => {
        const c = measureCopy(video.full, os.tmpdir());
        return `${rate(c.bytes, c.seconds)}  (${c.seconds.toFixed(1)}s)  <- mốc so sánh`;
    });
}

console.log('\n=== 4. Môi trường ===');
console.log('  node    :', process.version, process.platform, process.arch);
console.log('  đích là đường dẫn mạng:', DEST.startsWith('\\\\') ? 'CÓ (UNC \\\\server\\share — luôn chậm hơn ổ nội bộ)' : 'không');
console.log('\nMốc tham chiếu: SSD nội bộ 200-2000 MB/s, HDD nội bộ 80-160 MB/s, USB 3 ngoài 40-120 MB/s,');
console.log('USB 2 khoảng 25 MB/s. Dưới 10 MB/s trên ổ nội bộ là bất thường — nghi antivirus quét từng file');
console.log('hoặc ổ đang lỗi (ổ lỗi thì đọc bị thử lại nhiều lần, chậm rất thất thường).');
console.log('Kiểm tra antivirus và sức khoẻ ổ (PowerShell, Run as administrator):');
console.log('  Get-MpPreference | Select-Object DisableRealtimeMonitoring, ExclusionPath');
console.log('  Get-PhysicalDisk | Select-Object DeviceId, FriendlyName, MediaType, HealthStatus, OperationalStatus');
console.log('  Get-StorageReliabilityCounter -PhysicalDisk (Get-PhysicalDisk) | Select-Object DeviceId, ReadErrorsTotal, WriteErrorsTotal, Wear');
