# Local offline voice input for the todo field using sherpa-onnx (zipformer-ctc
# Chinese model) + Windows waveIn recording. Audio is recorded to a temporary
# WAV (in -TempWavPath, supplied by the main process inside a private temp dir)
# only for the duration of recognition and is deleted in finally; the main
# process also removes the temp dir if this process is killed on cancel/timeout.
# Nothing is sent over the network and no transcript/audio is logged.
#
# Prints JSON event/result lines to stdout:
#   { "event": "ready" }                       (after device opened + noise calibration)
#   { "ok": true, "text": "..." }
#   { "ok": false, "code": "NO_AUDIO_DEVICE" | "NO_SPEECH" | "MODEL_MISSING" | "TEMP_PATH_UNSUPPORTED" | "ENGINE_ERROR" }
#
# NOTE: ASCII-only on purpose. Windows PowerShell 5.1 reads BOM-less scripts as
# ANSI, so non-ASCII literals here would be garbled on non-UTF-8 code pages.
param(
  [string]$EngineDir = '',
  [string]$InputWav = '',
  [string]$TempWavPath = '',
  [string]$FinishFlagPath = '',
  [int]$InitialSilenceTimeoutMs = 5000,
  [int]$EndSilenceTimeoutMs = 700,
  [int]$MaxRecordMs = 8000
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $OutputEncoding = [Console]::OutputEncoding
} catch {
  # best effort; the main process decodes UTF-8
}

function Write-Result {
  param([hashtable]$Payload)
  $json = $Payload | ConvertTo-Json -Compress
  [Console]::Out.Write($json)
  [Console]::Out.Flush()
}

function Write-Ready {
  [Console]::Out.WriteLine('{"event":"ready"}')
  [Console]::Out.Flush()
}

function Write-WaveFile {
  param([string]$Path, [byte[]]$Pcm, [int]$SampleRate)
  $fs = [System.IO.File]::Create($Path)
  try {
    $bw = New-Object System.IO.BinaryWriter($fs)
    $dataLen = $Pcm.Length
    $bw.Write([System.Text.Encoding]::ASCII.GetBytes('RIFF'))
    $bw.Write([int](36 + $dataLen))
    $bw.Write([System.Text.Encoding]::ASCII.GetBytes('WAVEfmt '))
    $bw.Write([int]16)
    $bw.Write([int16]1)
    $bw.Write([int16]1)
    $bw.Write([int]$SampleRate)
    $bw.Write([int]($SampleRate * 2))
    $bw.Write([int16]2)
    $bw.Write([int16]16)
    $bw.Write([System.Text.Encoding]::ASCII.GetBytes('data'))
    $bw.Write([int]$dataLen)
    $bw.Write($Pcm)
    $bw.Flush()
  } finally {
    $fs.Dispose()
  }
}

$pathHelperSource = @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class BriefingPathHelper
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetShortPathName(string longPath, StringBuilder shortPath, uint size);

    public static string ShortPath(string longPath)
    {
        var sb = new StringBuilder(1024);
        uint n = GetShortPathName(longPath, sb, (uint)sb.Capacity);
        if (n == 0) return "";
        if (n >= sb.Capacity)
        {
            sb = new StringBuilder((int)n + 1);
            n = GetShortPathName(longPath, sb, (uint)sb.Capacity);
            if (n == 0) return "";
        }
        return sb.ToString();
    }
}
'@

$recorderSource = @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class BriefingVoiceRecorder
{
    [StructLayout(LayoutKind.Sequential)]
    struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct WAVEHDR
    {
        public IntPtr lpData;
        public uint dwBufferLength;
        public uint dwBytesRecorded;
        public IntPtr dwUser;
        public uint dwFlags;
        public uint dwLoops;
        public IntPtr lpNext;
        public IntPtr reserved;
    }

    [DllImport("winmm.dll")] static extern int waveInGetNumDevs();
    [DllImport("winmm.dll")] static extern int waveInOpen(out IntPtr hwi, uint uDeviceID, ref WAVEFORMATEX lpFormat, IntPtr dwCallback, IntPtr dwInstance, uint fdwOpen);
    [DllImport("winmm.dll")] static extern int waveInPrepareHeader(IntPtr hwi, IntPtr pwh, uint cbwh);
    [DllImport("winmm.dll")] static extern int waveInUnprepareHeader(IntPtr hwi, IntPtr pwh, uint cbwh);
    [DllImport("winmm.dll")] static extern int waveInAddBuffer(IntPtr hwi, IntPtr pwh, uint cbwh);
    [DllImport("winmm.dll")] static extern int waveInStart(IntPtr hwi);
    [DllImport("winmm.dll")] static extern int waveInStop(IntPtr hwi);
    [DllImport("winmm.dll")] static extern int waveInReset(IntPtr hwi);
    [DllImport("winmm.dll")] static extern int waveInClose(IntPtr hwi);

    const int SAMPLE_RATE = 16000;
    const uint WAVE_MAPPER = 0xFFFFFFFF;

    public class CaptureResult
    {
        public byte[] Pcm;
        public int SampleRate;
        public bool SpeechDetected;
        public int RecordedMs;
    }

    public static CaptureResult Record(int initialSilenceMs, int endSilenceMs, int maxRecordMs, Action onReady, string finishFlagPath)
    {
        if (waveInGetNumDevs() <= 0) throw new InvalidOperationException("NO_AUDIO_DEVICE");
        var format = new WAVEFORMATEX();
        format.wFormatTag = 1;
        format.nChannels = 1;
        format.nSamplesPerSec = SAMPLE_RATE;
        format.wBitsPerSample = 16;
        format.nBlockAlign = 2;
        format.nAvgBytesPerSec = SAMPLE_RATE * 2;
        IntPtr hwi;
        int rc = waveInOpen(out hwi, WAVE_MAPPER, ref format, IntPtr.Zero, IntPtr.Zero, 0);
        if (rc != 0) throw new InvalidOperationException("NO_AUDIO_DEVICE");
        int maxBytes = SAMPLE_RATE * 2 * maxRecordMs / 1000;
        int headerSize = Marshal.SizeOf(typeof(WAVEHDR));
        IntPtr header = Marshal.AllocHGlobal(headerSize);
        IntPtr data = Marshal.AllocHGlobal(maxBytes);
        bool prepared = false;
        bool queued = false;
        bool started = false;
        try
        {
            var hdr = new WAVEHDR();
            hdr.lpData = data;
            hdr.dwBufferLength = (uint)maxBytes;
            Marshal.StructureToPtr(hdr, header, false);
            if (waveInPrepareHeader(hwi, header, (uint)headerSize) != 0) throw new InvalidOperationException("NO_AUDIO_DEVICE");
            prepared = true;
            if (waveInAddBuffer(hwi, header, (uint)headerSize) != 0) throw new InvalidOperationException("NO_AUDIO_DEVICE");
            queued = true;
            if (waveInStart(hwi) != 0) throw new InvalidOperationException("NO_AUDIO_DEVICE");
            started = true;

            var sw = System.Diagnostics.Stopwatch.StartNew();
            bool speech = false;
            int processedBytes = 0;
            int chunkIndex = 0;
            double noiseMin = double.MaxValue;
            int noiseSamples = 0;
            double threshold = 320;
            int silenceMs = 0;
            int stepBytes = SAMPLE_RATE * 2 / 10; // 100 ms of 16 kHz mono 16-bit PCM
            const int CALIBRATION_CHUNKS = 3;
            const int PRE_ROLL_CHUNKS = 2;
            bool readyNotified = false;
            int speechStartChunk = 0;
            int lastVoicedEnd = 0;
            byte[] chunk = new byte[stepBytes];

            while (sw.ElapsedMilliseconds < maxRecordMs)
            {
                Thread.Sleep(20);
                // The UI's "finish" action creates this sentinel file. Stop capturing
                // without discarding the speech already collected, then continue to
                // the normal WAV/trimming/inference path below.
                if (!string.IsNullOrEmpty(finishFlagPath) && System.IO.File.Exists(finishFlagPath)) break;
                var cur = (WAVEHDR)Marshal.PtrToStructure(header, typeof(WAVEHDR));
                int captured = (int)Math.Min(cur.dwBytesRecorded, (uint)maxBytes);
                if (captured - processedBytes < stepBytes) continue;
                Marshal.Copy(new IntPtr(data.ToInt64() + processedBytes), chunk, 0, stepBytes);
                processedBytes += stepBytes;
                double sum = 0;
                int samples = stepBytes / 2;
                for (int n = 0; n < samples; n++)
                {
                    short s = (short)(chunk[n * 2] | (chunk[n * 2 + 1] << 8));
                    sum += (double)s * s;
                }
                double rms = Math.Sqrt(sum / samples);

                if (chunkIndex < CALIBRATION_CHUNKS)
                {
                    // Noise floor = minimum RMS over the first 300 ms (robust to a sudden click/onset).
                    // "ready" is emitted only after calibration so the UI prompt appears exactly when
                    // speech detection starts, not before the device/calibration is actually ready.
                    if (rms < noiseMin) noiseMin = rms;
                    noiseSamples++;
                    threshold = Math.Max(300, Math.Min(1500, noiseMin * 3.0));
                    chunkIndex++;
                    if (noiseSamples == CALIBRATION_CHUNKS && !readyNotified)
                    {
                        readyNotified = true;
                        if (onReady != null)
                        {
                            try { onReady(); } catch { }
                        }
                    }
                    continue;
                }

                if (!speech)
                {
                    if (rms > threshold)
                    {
                        speech = true;
                        speechStartChunk = Math.Max(0, chunkIndex - PRE_ROLL_CHUNKS);
                        lastVoicedEnd = processedBytes;
                        silenceMs = 0;
                    }
                    else if (sw.ElapsedMilliseconds >= initialSilenceMs)
                    {
                        break;
                    }
                }
                else
                {
                    if (rms > threshold * 0.55)
                    {
                        lastVoicedEnd = processedBytes;
                        silenceMs = 0;
                    }
                    else
                    {
                        silenceMs += 100;
                    }
                    if (silenceMs >= endSilenceMs) break;
                }
                chunkIndex++;
            }
            waveInStop(hwi);
            waveInReset(hwi);
            var finalHdr = (WAVEHDR)Marshal.PtrToStructure(header, typeof(WAVEHDR));
            int recorded = (int)Math.Min(finalHdr.dwBytesRecorded, (uint)maxBytes);
            var result = new CaptureResult();
            result.SampleRate = SAMPLE_RATE;
            result.SpeechDetected = speech;
            result.RecordedMs = (int)sw.ElapsedMilliseconds;
            if (speech && lastVoicedEnd > 0)
            {
                // Keep 200 ms pre-roll and 200 ms trailing pad, dropping leading/trailing silence
                // so recognition stays fast and avoids hallucinated text from long silence.
                int startBytes = Math.Min(speechStartChunk * stepBytes, recorded);
                int endBytes = Math.Min(recorded, lastVoicedEnd + PRE_ROLL_CHUNKS * stepBytes);
                if (endBytes > startBytes)
                {
                    int length = endBytes - startBytes;
                    result.Pcm = new byte[length];
                    Marshal.Copy(new IntPtr(data.ToInt64() + startBytes), result.Pcm, 0, length);
                }
                else
                {
                    result.Pcm = new byte[0];
                }
            }
            else
            {
                result.Pcm = new byte[0];
            }
            return result;
        }
        finally
        {
            if (started)
            {
                try { waveInStop(hwi); } catch { }
            }
            if (queued)
            {
                // Reset even when waveInStart failed: a queued buffer must be returned before unprepare/free.
                try { waveInReset(hwi); } catch { }
            }
            if (prepared)
            {
                try { waveInUnprepareHeader(hwi, header, (uint)headerSize); } catch { }
            }
            try { waveInClose(hwi); } catch { }
            Marshal.FreeHGlobal(data);
            Marshal.FreeHGlobal(header);
        }
    }
}
'@

$tempWav = ''
$engineTempWav = ''
try {
  if (-not $EngineDir) {
    Write-Result @{ ok = $false; code = 'MODEL_MISSING' }
    exit 0
  }
  $sherpaExe = Join-Path $EngineDir 'bin\sherpa-onnx-offline.exe'
  $tokensPath = Join-Path $EngineDir 'model\tokens.txt'
  $modelPath = Join-Path $EngineDir 'model\model.int8.onnx'
  foreach ($p in @($sherpaExe, $tokensPath, $modelPath)) {
    if (-not (Test-Path -LiteralPath $p)) {
      Write-Result @{ ok = $false; code = 'MODEL_MISSING' }
      exit 0
    }
  }
  $enginePath = (Resolve-Path -LiteralPath $EngineDir).Path

  $plannedTempWav = $TempWavPath
  if (-not $InputWav -and -not $plannedTempWav) {
    $plannedTempWav = Join-Path ([System.IO.Path]::GetTempPath()) ('briefing-voice-' + [guid]::NewGuid().ToString('N') + '.wav')
  }

  # sherpa-onnx CLI parses Windows argv as ANSI, so non-ASCII paths fail. Before recording,
  # verify that a non-ASCII temp WAV can still be handled: either its directory has an ASCII
  # 8.3 short path, or the engine dir is writable for the ASCII staging copy.
  if (-not $InputWav -and ($plannedTempWav -cnotmatch '^[\x00-\x7F]+$')) {
    $shortParent = ''
    try {
      if (-not ('BriefingPathHelper' -as [type])) {
        Add-Type -TypeDefinition $pathHelperSource -Language CSharp
      }
      $shortParent = [BriefingPathHelper]::ShortPath([System.IO.Path]::GetDirectoryName($plannedTempWav))
    } catch {
      $shortParent = ''
    }
    $asciiCandidate = ''
    if ($shortParent -and ($shortParent -cmatch '^[\x00-\x7F]+$')) {
      $asciiCandidate = Join-Path $shortParent ([System.IO.Path]::GetFileName($plannedTempWav))
    }
    if (-not $asciiCandidate -or ($asciiCandidate -cnotmatch '^[\x00-\x7F]+$')) {
      $probe = Join-Path $enginePath ('briefing-voice-probe-' + [guid]::NewGuid().ToString('N') + '.tmp')
      $writable = $false
      try {
        [System.IO.File]::WriteAllBytes($probe, [byte[]]@(0))
        $writable = $true
      } catch {
        $writable = $false
      }
      Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
      if (-not $writable) {
        Write-Result @{ ok = $false; code = 'TEMP_PATH_UNSUPPORTED' }
        exit 0
      }
    }
  }

  $wavPath = $InputWav
  if (-not $wavPath) {
    Add-Type -TypeDefinition $recorderSource -Language CSharp
    try {
      $readyAction = [System.Action]{ Write-Ready }
      $cap = [BriefingVoiceRecorder]::Record($InitialSilenceTimeoutMs, $EndSilenceTimeoutMs, $MaxRecordMs, $readyAction, $FinishFlagPath)
    } catch {
      $msg = $_.Exception.Message
      if ($msg -and $msg.StartsWith('NO_AUDIO_DEVICE')) {
        Write-Result @{ ok = $false; code = 'NO_AUDIO_DEVICE' }
      } else {
        Write-Result @{ ok = $false; code = 'ENGINE_ERROR' }
      }
      exit 0
    }
    if (-not $cap.SpeechDetected -or $cap.Pcm.Length -le 0) {
      Write-Result @{ ok = $false; code = 'NO_SPEECH' }
      exit 0
    }
    $tempWav = $plannedTempWav
    Write-WaveFile -Path $tempWav -Pcm $cap.Pcm -SampleRate $cap.SampleRate
    $wavPath = $tempWav
  } elseif (-not (Test-Path -LiteralPath $wavPath)) {
    Write-Result @{ ok = $false; code = 'ENGINE_ERROR' }
    exit 0
  }

  # Run sherpa-onnx with its working directory set to the engine dir and ASCII-only relative
  # paths for executable/model/tokens. For a non-ASCII WAV path try the 8.3 short path first,
  # otherwise copy the short-lived WAV to an ASCII-named file inside the engine dir.
  $inferenceWav = $wavPath
  if ($wavPath -cnotmatch '^[\x00-\x7F]+$') {
    $short = ''
    try {
      if (-not ('BriefingPathHelper' -as [type])) {
        Add-Type -TypeDefinition $pathHelperSource -Language CSharp
      }
      $short = [BriefingPathHelper]::ShortPath($wavPath)
    } catch {
      $short = ''
    }
    if ($short -and ($short -cmatch '^[\x00-\x7F]+$') -and (Test-Path -LiteralPath $short)) {
      $inferenceWav = $short
    } else {
      $engineTempWav = Join-Path $enginePath ('briefing-voice-' + [guid]::NewGuid().ToString('N') + '.wav')
      $copied = $false
      try {
        Copy-Item -LiteralPath $wavPath -Destination $engineTempWav -Force
        $copied = $true
      } catch {
        $copied = $false
      }
      if (-not $copied) {
        Write-Result @{ ok = $false; code = 'TEMP_PATH_UNSUPPORTED' }
        exit 0
      }
      $inferenceWav = [System.IO.Path]::GetFileName($engineTempWav)
    }
  }

  Push-Location -LiteralPath $enginePath
  try {
    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $lines = & '.\bin\sherpa-onnx-offline.exe' '--tokens=model\tokens.txt' '--zipformer-ctc-model=model\model.int8.onnx' '--num-threads=2' '--decoding-method=greedy_search' $inferenceWav 2>$null
    } finally {
      $ErrorActionPreference = $previousPreference
    }
  } finally {
    Pop-Location
  }

  $parsed = $null
  if ($lines) {
    foreach ($line in @($lines)) {
      $textLine = ([string]$line).Trim()
      if (-not $textLine.StartsWith('{')) { continue }
      try {
        $obj = $textLine | ConvertFrom-Json
        if ($null -ne $obj -and $null -ne $obj.text) { $parsed = $obj }
      } catch {}
    }
  }
  if ($null -eq $parsed) {
    Write-Result @{ ok = $false; code = 'ENGINE_ERROR' }
    exit 0
  }
  $text = ([string]$parsed.text).Trim()
  if (-not $text) {
    Write-Result @{ ok = $false; code = 'NO_SPEECH' }
    exit 0
  }
  Write-Result @{ ok = $true; text = $text }
} catch {
  Write-Result @{ ok = $false; code = 'ENGINE_ERROR' }
} finally {
  if ($tempWav) {
    Remove-Item -LiteralPath $tempWav -Force -ErrorAction SilentlyContinue
  }
  if ($engineTempWav) {
    Remove-Item -LiteralPath $engineTempWav -Force -ErrorAction SilentlyContinue
  }
}
