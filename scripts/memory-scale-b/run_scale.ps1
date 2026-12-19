param(
  [ValidateSet(10000, 300000, 1000000, 100000, 10000000)]
  [int]$Records = 10000,
  [ValidateSet('capacity', 'history')]
  [string]$Mode = 'capacity',
  [int]$Seed = 20261219,
  [string]$Root = 'D:\MyMuse-work\memory-scale-b',
  [string]$ModelDir = 'D:\MyMuse-work\memory-b',
  [string]$Python = '.\.venv\Scripts\python.exe',
  [switch]$Resume,
  [switch]$SkipExact,
  [switch]$SkipAnn,
  [int]$Batch = 128,
  [int]$CheckpointEvery = 20,
  [int]$Workers = 1,
  [int]$Threads = 8,
  [switch]$NoSortByLength
)

$ErrorActionPreference = 'Stop'
$corpusDir = Join-Path $Root 'corpus'
$indexDir = Join-Path $Root ('index\cap' + $Records)
$reportDir = Join-Path $Root 'reports'
New-Item -ItemType Directory -Force -Path $corpusDir, $indexDir, $reportDir | Out-Null

$tag = "$Mode-$Records-s$Seed"
$corpus = Join-Path $corpusDir "corpus-$tag.jsonl"
$queries = Join-Path $corpusDir "queries-$tag.jsonl"
$buildLog = Join-Path $reportDir "build-$Records.json"

$env:PYTHONPATH = Join-Path $ModelDir 'cpu'
$env:MYMUSE_BGE_DIR = $ModelDir

Write-Host "[1/4] Generate corpus: records=$Records mode=$Mode seed=$Seed"
if (-not (Test-Path $corpus)) {
  & npx tsx benchmarks/memory-scale-b/generate.ts --count $Records --seed $Seed --mode $Mode --out $corpusDir
  if ($LASTEXITCODE -ne 0) { throw 'corpus generation failed' }
} else {
  Write-Host "Reuse existing corpus: $corpus"
}

Write-Host "[2/4] Build BGE vectors with checkpoints (resume=$Resume)"
$buildArgs = @('benchmarks/memory-scale-b/build_index.py', '--corpus', $corpus, '--out', $indexDir, '--model-dir', $ModelDir, '--batch', "$Batch", '--checkpoint-every', "$CheckpointEvery", '--workers', "$Workers", '--threads', "$Threads")
if (-not $NoSortByLength) { $buildArgs += '--sort-by-length' }
if ($Resume) { $buildArgs += '--resume' }
& $Python @buildArgs
if ($LASTEXITCODE -ne 0) { throw 'index build failed' }

if (-not $SkipExact) {
  Write-Host "[3/4] Exact reference scan (memmap; expect long runtime at 300k/1M)"
  & $Python benchmarks/memory-scale-b/exact_reference.py --corpus $corpus --queries $queries --model-dir $ModelDir --output (Join-Path $reportDir "exact-$Records.json")
  if ($LASTEXITCODE -ne 0) { throw 'exact reference failed' }
} else {
  Write-Host '[3/4] Skip exact reference (flag)'
}

if (-not $SkipAnn) {
  Write-Host "[4/4] ANN + hybrid benchmark on built index"
  $nlist = [math]::Max(64, [int]([math]::Sqrt($Records)))
  $probe = if ($Records -ge 1000000) { '1,4,8,16,32,64,128,256' } else { '1,4,8,16,32,64' }
  & $Python benchmarks/memory-scale-b/ann_benchmark.py --mode index --index-dir $indexDir --query-file $queries --model-dir $ModelDir --hybrid --max-queries 240 --nlist $nlist --nprobe-grid $probe --output (Join-Path $reportDir "ann-$Records.json")
  if ($LASTEXITCODE -ne 0) { throw 'ANN benchmark failed' }
} else {
  Write-Host '[4/4] Skip ANN benchmark (flag)'
}

Write-Host "Done. Manifest: $(Join-Path $indexDir 'manifest.json')"
