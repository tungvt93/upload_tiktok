// Chẩn đoán lỗi "UNKNOWN: unknown error, scandir <folder>" mà /api/distribution/distribute
// báo khi quét folder nguồn. Chạy trên đúng máy gặp lỗi:
//
//   node backend/diag-scandir.mjs "F:\downloads\06_09_2026\Tips 1"
//
// Không sửa gì, chỉ đọc. Mục tiêu là tách được 4 nhóm nguyên nhân:
//   - tên folder có space/dấu chấm ở cuối (Win32 cắt mất khi mở)  -> prefix \\?\ sẽ chạy được
//   - reparse point: junction/symlink/OneDrive placeholder        -> lstat báo symlink, hoặc scan fail
//   - ổ đĩa lỗi / tháo ra giữa chừng                              -> mọi thao tác đều fail
//   - lỗi tạm thời do tiến trình khác đang khoá folder            -> chạy lại thì hết

import fs from 'node:fs';
import path from 'node:path';

const TARGET = process.argv[2] || 'F:\\downloads\\06_09_2026\\Tips 1';
const parent = path.dirname(TARGET);
const leaf = path.basename(TARGET);

const show = (name, fn) => {
    try {
        console.log(`  ${name.padEnd(28)} OK    ${fn()}`);
    } catch (e) {
        console.log(`  ${name.padEnd(28)} FAIL  code=${e.code} errno=${e.errno} syscall=${e.syscall}`);
    }
};

console.log('TARGET :', JSON.stringify(TARGET));
console.log('parent :', JSON.stringify(parent));
console.log('leaf   :', JSON.stringify(leaf), `(len=${leaf.length})`);

console.log('\n=== 1. Các thao tác trên chính folder lỗi ===');
show('readdirSync', () => `${fs.readdirSync(TARGET).length} entries`);
// Prefix \\?\ bỏ qua bước chuẩn hoá path của Win32 (không cắt space/dấu chấm cuối, bỏ
// giới hạn MAX_PATH). Nó chỉ có nghĩa trên Windows — nơi khác sẽ fail và bỏ qua được.
if (process.platform === 'win32') {
    show('readdirSync \\\\?\\ prefix', () => `${fs.readdirSync(`\\\\?\\${TARGET}`).length} entries`);
} else {
    console.log(`  ${'readdirSync \\\\?\\ prefix'.padEnd(28)} SKIP  (chỉ áp dụng trên Windows)`);
}
// Quan trọng: opendir trên Windows dùng FindFirstFile, còn readdirSync dùng
// NtQueryDirectoryFile. Nếu opendir liệt kê được file trong khi readdirSync fail thì
// folder KHÔNG hỏng — chỉ là đường readdir bị driver/filter chặn, và app có thể đọc
// bằng đường này. Vì vậy phải đọc thật chứ không chỉ mở rồi đóng.
show('opendir + readSync', () => {
    const handle = fs.opendirSync(TARGET);
    const names = [];
    try {
        for (let e = handle.readSync(); e !== null; e = handle.readSync()) {
            names.push(`${e.name}${e.isDirectory() ? '/' : ''}`);
        }
    } finally {
        handle.closeSync();
    }
    return `${names.length} entries` + (names.length ? `: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ', ...' : ''}` : '');
});
show('statSync', () => { const s = fs.statSync(TARGET); return `isDir=${s.isDirectory()} size=${s.size}`; });
show('lstatSync', () => { const s = fs.lstatSync(TARGET); return `isDir=${s.isDirectory()} isSymlink=${s.isSymbolicLink()}`; });
show('realpathSync', () => JSON.stringify(fs.realpathSync(TARGET)));
show('readlinkSync', () => JSON.stringify(fs.readlinkSync(TARGET)));
show('access R_OK', () => { fs.accessSync(TARGET, fs.constants.R_OK); return 'readable'; });

console.log('\n=== 2. Folder cha liệt kê được không, tên chính xác là gì ===');
let entries = [];
try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
    console.log(`  parent readdir OK: ${entries.length} entries`);
} catch (e) {
    console.log(`  parent readdir FAIL code=${e.code} errno=${e.errno}`);
}
for (const e of entries) {
    if (!e.isDirectory() && !e.isSymbolicLink()) continue;
    const codes = Array.from(e.name).map((c) => c.charCodeAt(0));
    // Win32 cắt space/dấu chấm ở cuối tên khi mở; NBSP và ký tự điều khiển cũng hay gây lỗi lạ.
    const suspicious = /[ .]$/.test(e.name) || codes.some((c) => c < 32 || c === 0xa0 || c > 0x2000);
    const full = path.join(parent, e.name);
    let kind = 'dir';
    try {
        if (fs.lstatSync(full).isSymbolicLink()) kind = 'SYMLINK/JUNCTION';
    } catch {
        kind = 'lstat-failed';
    }
    let scan = 'scan-ok';
    try {
        fs.readdirSync(full);
    } catch (err) {
        scan = `SCAN-FAIL(${err.code})`;
    }
    console.log(`  [${e.name}] len=${e.name.length} ${kind} ${scan}${suspicious ? '  <-- TÊN BẤT THƯỜNG' : ''}`);
    if (suspicious) console.log(`      charCodes: ${codes.join(',')}`);
}

console.log('\n=== 3. Thông tin môi trường ===');
console.log('  node    :', process.version);
console.log('  platform:', process.platform, process.arch);
