// Chẩn đoán ổ đĩa chậm ở tầng Windows, không liên quan tới app.
// Dùng khi copy bằng Ctrl-C / Ctrl-V trong Explorer cũng chậm — lúc đó lỗi nằm ở ổ,
// driver, hoặc antivirus, chứ không phải ở code.
//
//   node backend/diag-disk.mjs F
//
// Nên mở Git Bash / Command Prompt bằng "Run as administrator": vài mục (chỉ số lỗi
// SMART, phân tích phân mảnh) không có quyền admin thì Windows không trả về.
// Đặt DIAG_WINSAT=1 để chạy thêm bài benchmark tuần tự của Windows (mất khoảng 1 phút).
//
// Script chỉ đọc thông tin, không sửa gì trên ổ.

import { execFileSync } from 'node:child_process';

const DRIVE = (process.argv[2] || 'F').replace(/[:\\/]/g, '').toUpperCase();

if (process.platform !== 'win32') {
    console.error(`Script này chỉ chạy trên Windows (máy hiện tại: ${process.platform}).`);
    process.exit(1);
}

const run = (title, command, note) => {
    console.log(`\n=== ${title} ===`);
    try {
        const out = execFileSync(
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
            { encoding: 'utf8', timeout: 180000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }
        ).trim();
        console.log(out || '(không có dữ liệu)');
    } catch (err) {
        // Một ổ đang lỗi có thể làm chính lệnh truy vấn treo tới hết timeout — bản thân
        // việc đó đã là một triệu chứng, nên in ra rồi chạy tiếp mục sau.
        const reason = err.signal === 'SIGTERM' ? 'quá 180s không trả lời (bản thân điều này đã bất thường)' : (err.stderr || err.message || '').toString().trim();
        console.log(`KHÔNG LẤY ĐƯỢC: ${reason}`);
    }
    if (note) console.log(`  → ${note}`);
};

console.log(`Ổ đang kiểm tra: ${DRIVE}:`);
run(
    '0. Có đang chạy với quyền administrator không',
    "if (([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { 'CO quyen admin' } else { 'KHONG co quyen admin - vai muc duoi se trong' }"
);

run(
    '1. Ổ vật lý: loại ổ, đường kết nối, tình trạng',
    "Get-PhysicalDisk | Select-Object DeviceId,FriendlyName,MediaType,BusType,@{n='SizeGB';e={[math]::Round($_.Size/1GB)}},HealthStatus,OperationalStatus | Format-Table -AutoSize",
    'MediaType=HDD là ổ cơ. BusType=USB thì tốc độ còn phụ thuộc cổng và dây. '
    + 'HealthStatus khác Healthy, hoặc OperationalStatus khác OK, là ổ đang có vấn đề.'
);

run(
    `2. Ổ ${DRIVE}: nằm trên đĩa vật lý nào`,
    `Get-Partition -DriveLetter ${DRIVE} | Get-Disk | Select-Object Number,FriendlyName,BusType,HealthStatus,OperationalStatus | Format-Table -AutoSize`,
    'Lấy FriendlyName (model) đem tra Google kèm chữ "SMR": ổ SMR ghi được vài chục GB đầu '
    + 'rồi tụt xuống 5-20 MB/s hàng chục phút mà không báo lỗi gì.'
);

run(
    `3. Volume ${DRIVE}: filesystem, dung lượng trống`,
    `Get-Volume -DriveLetter ${DRIVE} | Select-Object DriveLetter,FileSystem,FileSystemLabel,HealthStatus,@{n='FreeGB';e={[math]::Round($_.SizeRemaining/1GB)}},@{n='SizeGB';e={[math]::Round($_.Size/1GB)}} | Format-Table -AutoSize`,
    'Còn dưới 10% dung lượng trống thì NTFS phân mảnh nặng và ghi chậm hẳn. '
    + 'HealthStatus khác Healthy là khớp với lỗi index đã gặp.'
);

run(
    '4. Chỉ số lỗi đọc/ghi của ổ (cần quyền admin)',
    "Get-PhysicalDisk | Get-StorageReliabilityCounter | Select-Object DeviceId,Temperature,ReadErrorsTotal,ReadErrorsUncorrected,WriteErrorsTotal,WriteErrorsUncorrected,PowerOnHours,Wear | Format-Table -AutoSize",
    'ReadErrorsUncorrected hoặc WriteErrorsUncorrected khác 0 = ổ đang hỏng, cần thay. '
    + 'ReadErrorsTotal lớn mà Uncorrected bằng 0 nghĩa là ổ đọc lại nhiều lần mới xong — '
    + 'đó chính là cảm giác "cực kỳ chậm".'
);

run(
    '5. Sự kiện lỗi đĩa trong 7 ngày qua, đếm theo mã',
    "$ids=@(7,9,11,15,51,52,55,98,129,140,153); $ev = Get-WinEvent -FilterHashtable @{LogName='System'; StartTime=(Get-Date).AddDays(-7)} -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.Id -or $_.ProviderName -match 'disk|Ntfs|volmgr|stor|USBSTOR' }; if ($ev) { $ev | Group-Object Id | Sort-Object Count -Descending | Select-Object Count,@{n='EventId';e={$_.Name}},@{n='Provider';e={$_.Group[0].ProviderName}} | Format-Table -AutoSize } else { 'Khong co su kien dia nao trong 7 ngay qua' }",
    'Đây là mục quan trọng nhất. Ý nghĩa: 153 = thao tác I/O phải thử lại (dấu hiệu kinh điển '
    + 'của ổ sắp hỏng, và đúng là chậm khủng khiếp), 7/55 = bad block / hỏng cấu trúc NTFS, '
    + '11/129 = lỗi controller hoặc dây cáp, 51 = lỗi khi ghi, 157/140 = ổ bị rớt kết nối.'
);

run(
    '6. Vài sự kiện gần nhất, xem chi tiết',
    "$ids=@(7,9,11,15,51,52,55,98,129,140,153); Get-WinEvent -FilterHashtable @{LogName='System'; StartTime=(Get-Date).AddDays(-7)} -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.Id } | Select-Object -First 5 TimeCreated,Id,ProviderName,Message | Format-List"
);

run(
    '7. Antivirus có quét thời gian thực không',
    "Get-MpPreference | Select-Object DisableRealtimeMonitoring,@{n='ExclusionPath';e={($_.ExclusionPath -join '; ')}} | Format-List",
    'DisableRealtimeMonitoring=False nghĩa là Defender quét toàn bộ nội dung từng file vừa ghi. '
    + `Với video vài trăm MB thì rất nặng — thêm F:\\ (hoặc riêng folder downloads và profiles) vào ExclusionPath để thử.`
);

run(
    `8. Mức phân mảnh của ổ ${DRIVE} (cần quyền admin)`,
    `Optimize-Volume -DriveLetter ${DRIVE} -Analyze -Verbose 4>&1 | Out-String`,
    'Trên HDD, phân mảnh trên 15-20% làm mỗi lần đọc file thành nhiều lần nhảy đầu từ. '
    + `Khắc phục: Optimize-Volume -DriveLetter ${DRIVE} -Defrag (chạy lâu, nên để qua đêm).`
);

if (process.env.DIAG_WINSAT === '1') {
    run(
        `9. Benchmark tuần tự của Windows cho ổ ${DRIVE} (cần quyền admin, khoảng 1 phút)`,
        `winsat disk -drive ${DRIVE} | Out-String`,
        'Đây là tốc độ thật của ổ, không qua app. HDD khoẻ: đọc/ghi tuần tự 80-160 MB/s. '
        + 'Dưới 20 MB/s trên ổ cơ nội bộ là hỏng hoặc đang bị quét/đọc lại liên tục.'
    );
} else {
    console.log('\n=== 9. Benchmark tuần tự (bỏ qua) ===');
    console.log('  → Chạy lại với DIAG_WINSAT=1 để đo tốc độ thật của ổ: DIAG_WINSAT=1 node backend/diag-disk.mjs ' + DRIVE);
}

console.log('\n=== Cách đọc kết quả ===');
console.log('  Mục 5 có nhiều event 153 -> ổ đang hỏng, mọi thứ chậm là hệ quả. Sao lưu rồi thay ổ.');
console.log('  Mục 4 có Uncorrected khác 0 -> ổ hỏng, kết luận chắc chắn.');
console.log('  Mục 1/2 là USB hoặc SMR -> chậm do bản chất phần cứng, không sửa bằng phần mềm được.');
console.log('  Mục 7 bật realtime, mục 5 sạch -> thử loại trừ antivirus rồi đo lại.');
console.log('  Tất cả đều sạch mà vẫn chậm -> đo bằng: node backend/diag-copy-speed.mjs "<nguồn>" "<đích>"');
