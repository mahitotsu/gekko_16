# 実験 4 の作業環境。1 人 1 台の Lambda MicroVM で、ブラウザ版の VS Code（code serve-web）を動かし、
# Claude Code は Strands Box の中で動かす。外部の取得物は versions.env の SHA-256 で照らし合わせる。
FROM public.ecr.aws/lambda/microvms:al2023-minimal

# python3-botocore: efs-utils が、名前付きのプロファイルの credential_process を実行するのに使う（実験 12。awscli-2 の botocore はシステムの Python から使えない）
RUN dnf install -y python3 tar gzip util-linux shadow-utils findutils procps-ng \
        amazon-efs-utils python3-botocore git awscli-2 libstdc++ \
    && dnf clean all \
    && sed -i 's/^#region = us-east-1/region = ap-northeast-1/' /etc/amazon/efs/efs-utils.conf \
    && grep -q '^region = ap-northeast-1' /etc/amazon/efs/efs-utils.conf \
    && test "$(uname -m)" = aarch64

COPY versions.env /opt/gekko16/versions.env

# nftables: ランチャーが、dev（人）から IMDS（実行ロールの資格情報）への通信を捨てる（実験 14）。
# Docker は入れない。Lambda MicroVMs は PID 1 に NoNewPrivs を付けるので、rootless の Docker（newuidmap）も sudo も動かない。
# root の dockerd を docker グループで使わせると、dev が root になれる（実験 9 で入れ、実験 14 で外した）
RUN dnf install -y nftables && dnf clean all && nft --version

# Box CLI（box、Box Core の 2 つの補助、resources）
RUN . /opt/gekko16/versions.env \
    && curl -fsSL --retry 3 -o /tmp/box-cli.tar.gz "$BOX_CLI_URL" \
    && echo "$BOX_CLI_SHA256  /tmp/box-cli.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/box-cli && tar -xzf /tmp/box-cli.tar.gz -C /opt/box-cli --no-same-owner \
    && rm /tmp/box-cli.tar.gz \
    && /opt/box-cli/box --version

# VS Code CLI
RUN . /opt/gekko16/versions.env \
    && curl -fsSL --retry 3 -o /tmp/vscode-cli.tar.gz "$VSCODE_CLI_URL" \
    && echo "$VSCODE_CLI_SHA256  /tmp/vscode-cli.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/vscode && tar -xzf /tmp/vscode-cli.tar.gz -C /opt/vscode --no-same-owner \
    && rm /tmp/vscode-cli.tar.gz \
    && /opt/vscode/code --version

# Claude Code の拡張（VSIX）と、その中の本体。本体は Box の中で動かす
COPY build/extract-claude.py /opt/gekko16/build/extract-claude.py
RUN . /opt/gekko16/versions.env \
    && curl -fsSL --retry 3 -o /tmp/claude-code.vsix.gz "$CLAUDE_CODE_VSIX_URL" \
    && echo "$CLAUDE_CODE_VSIX_SHA256  /tmp/claude-code.vsix.gz" | sha256sum -c - \
    && mkdir -p /opt/gekko16/vsix /opt/gekko16/claude \
    && gzip -dc /tmp/claude-code.vsix.gz > /opt/gekko16/vsix/claude-code.vsix \
    && rm /tmp/claude-code.vsix.gz \
    && python3 -I /opt/gekko16/build/extract-claude.py /opt/gekko16/vsix/claude-code.vsix /opt/gekko16/claude/claude "$CLAUDE_CODE_VERSION" \
    && /opt/gekko16/claude/claude --version

# 利用者（実験 14）。
# - dev: 人。EFS のアクセスポイントの uid と gid に合わせる。HOME はローカルに置く（EFS に置かない）。
#   IMDS には届かない（ランチャーの nftables）。
# - agent: Box（門番と囲い）と、資格情報の要る補助を動かす。IMDS に届く。ランチャーが、dev の依頼で起動する。dev のグループに入れる
#   （EFS をマウントできなかったときのローカルの /workspace に書くため。EFS ではアクセスポイントが uid を 1000 に固定する）
# - git: 作業のファイルの持ち主（1000）と agent が違うので、Box の中の git のために /workspace の下を安全と扱う
RUN useradd -m -u 1000 dev \
    && useradd -m -u 1001 -G dev agent \
    && chmod 0700 /home/agent \
    && mkdir -p /workspace /etc/gekko16 \
    && chown -R dev:dev /workspace \
    && chmod 2775 /workspace \
    && git config --system --add safe.directory '/workspace/*' \
    && git config --system --add safe.directory /workspace

COPY box/ /opt/gekko16/box/
COPY bin/box-claude bin/gekko16-github-token bin/gekko16-agent bin/git-credential-gekko16 bin/gekko16-efs-credentials /opt/gekko16/bin/
COPY libexec/box-claude libexec/gekko16-github-token /opt/gekko16/libexec/
COPY launcher.py /opt/gekko16/launcher.py
COPY build/prefetch-vscode.sh /opt/gekko16/build/prefetch-vscode.sh
COPY vscode/machine-settings.json /opt/gekko16/vscode/machine-settings.json
COPY vscode/theme /opt/gekko16/vscode/theme
COPY build/pack-vsix.py /opt/gekko16/build/pack-vsix.py
# ターミナルの git が github.com の認証を求めたら、仲介からトークンを受け取る（実験 10）。ほかのホストには使わない
# EFS のマウントは、実行ロールではなく、仲介が返すマウント用の資格情報で行う（実験 12）。efs-utils がプロファイルを読む
RUN chmod 0755 /opt/gekko16/bin/* /opt/gekko16/libexec/* /opt/gekko16/build/prefetch-vscode.sh \
    && chmod -R go-w /opt/gekko16 \
    && install -d -m 0700 /root/.aws \
    && printf '[profile gekko16-efs]\ncredential_process = /opt/gekko16/bin/gekko16-efs-credentials\n' > /root/.aws/config \
    && chmod 0600 /root/.aws/config \
    && git config --system credential.https://github.com.helper /opt/gekko16/bin/git-credential-gekko16

# VS Code のサーバーを取得し、拡張を入れる。実行中は Microsoft のドメインに届かないので、ここで済ませる
RUN /opt/gekko16/build/prefetch-vscode.sh

EXPOSE 8000 9000
CMD ["python3", "-I", "/opt/gekko16/launcher.py"]
