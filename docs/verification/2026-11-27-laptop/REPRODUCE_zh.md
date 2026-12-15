# 本机验收复现

本轮使用 Windows、Node 24、Python 3.13、Docker Desktop WSL2、PostgreSQL 16、Chrome、DeepSeek 和真实 KVM。Docker Desktop 数据目录位于 D 盘。把本轮报告放到 D:/MyMuse-work/reports/laptop-2026-11-27。重启 WSL 后重新检查 /dev/kvm。以下命令从仓库根目录运行。

## 专用服务

以下命令使用现有 KVM 实验资产。D:/MyMuse-work/live-assets 内需有 cloud-hypervisor-static、bzImage-x86_64、guest.raw、mymuse-infra 和 spire/ 下的 1.14.0 server/agent 发行归档。Linux 镜像准备见 [guest 镜像说明](../../../infra/ch/README.md)。测试用 PostgreSQL 只映射到回环端口，不接入用户数据库。Docker 网络已有时复用。

~~~powershell
docker network inspect mymuse-two-vm-net
docker run -d --rm --name mymuse-laptop-eval-pg --network mymuse-two-vm-net -p 127.0.0.1:54892:5432 -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=mymuse_laptop postgres:16-alpine
docker exec mymuse-laptop-eval-pg pg_isready -U postgres -d mymuse_laptop
docker run -d --rm --name mymuse-laptop-eval-infra --network mymuse-two-vm-net --device /dev/kvm --device /dev/net/tun --cap-add NET_ADMIN -p 127.0.0.1:48899:48899 -v D:/MyMuse-work/live-assets:/assets:ro -v mymuse-laptop-eval-vm:/vm -e DATABASE_URL=postgresql://postgres@mymuse-laptop-eval-pg:5432/mymuse_laptop -e DATA_DIR=/vm/faults -e MACHINE_PROVIDER=cloud-hypervisor -e CLOUD_HYPERVISOR_BIN=/assets/cloud-hypervisor-static -e MYMUSE_GUEST_KERNEL=/assets/bzImage-x86_64 -e MYMUSE_GUEST_DISK=/assets/guest.raw -e MYMUSE_INFRA_ADDRESS=:48899 --entrypoint sleep golang:1.24-bookworm infinity
docker exec mymuse-laptop-eval-infra sh -c 'apt-get -qq update && apt-get -qq install -y --no-install-recommends qemu-utils iproute2'
docker exec mymuse-laptop-eval-infra sh -c 'umask 077; openssl rand -base64 32 > /run/mymuse-fault.key; mkdir -p /vm/faults'
docker exec -d mymuse-laptop-eval-infra sh -c 'echo $$ > /vm/faults/infra.pid; export MYMUSE_ENCRYPTION_KEY=$(cat /run/mymuse-fault.key); exec /assets/mymuse-infra > /vm/faults/infra.log 2>&1'
curl.exe --fail http://127.0.0.1:48899/health
~~~

如果网络尚不存在，先运行 docker network create mymuse-two-vm-net。等数据库就绪再启动 Infra。实验卷内保留基础实验镜像和快照。单个 guest 配置为 1 GiB/2 vCPU。

## 运行测试

~~~powershell
$reports = 'D:/MyMuse-work/reports/laptop-2026-11-27'
New-Item -ItemType Directory -Force -Path $reports | Out-Null
$env:TMP = 'D:/MyMuse-work/tmp'
$env:TEMP = 'D:/MyMuse-work/tmp'
$env:MYMUSE_LIVE_DATABASE_URL = 'postgresql://postgres@127.0.0.1:54892/mymuse_laptop'
$env:MYMUSE_HANDOFF_TEST_DATABASE_URL = $env:MYMUSE_LIVE_DATABASE_URL

.\.venv\Scripts\python.exe benchmarks/laptop-faults.py "$reports/services-and-vm.json"
node --import tsx benchmarks/provider-process-loss.ts "$reports/provider-process-loss.json"
node --import tsx --import ./tests/setup.ts --test tests/task-handoff.test.ts
node --import tsx benchmarks/browser-crash.ts "$reports/browser-crash.json"
node --import tsx benchmarks/website-pilot.ts "$reports/website-extended.json" --extended

docker cp benchmarks/laptop-guest-spire.py mymuse-laptop-eval-infra:/tmp/laptop-guest-spire.py
docker cp infra/spiffe/laptop-guest-bootstrap.py mymuse-laptop-eval-infra:/tmp/laptop-guest-bootstrap.py
docker exec mymuse-laptop-eval-infra python3 /tmp/laptop-guest-spire.py /tmp/guest-spire-network.json /tmp/laptop-guest-bootstrap.py
docker cp mymuse-laptop-eval-infra:/tmp/guest-spire-network.json "$reports/guest-spire-network.json"
~~~

网站用例会调用已配置的 DeepSeek，只向模型提交公开资料和问题。回环 provider 接收测试数据。暂停 PostgreSQL 的故障用例和其他数据库用例应分开运行。两个 TAP 各用独立的直连子网。SPIRE 启动脚本把 bootstrap 材料放在各 guest 的临时目录中，报告只保留证书序列号及 SPIFFE ID。测试结束后运行 docker stop mymuse-laptop-eval-infra mymuse-laptop-eval-pg。

