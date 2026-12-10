# 実験 1・2 のプローブ。Lambda MicroVM の中で、Box と EFS が動くかを確かめる。
# 決まった検査だけを HTTP で受ける（probe.py）。任意のコマンドを実行する口は開けない。
FROM public.ecr.aws/lambda/microvms:al2023-minimal

RUN dnf install -y python3 tar gzip util-linux shadow-utils findutils amazon-efs-utils \
    && dnf clean all \
    && curl --version | head -1 \
    && sed -i 's/^#region = us-east-1/region = ap-northeast-1/' /etc/amazon/efs/efs-utils.conf \
    && grep -q '^region = ap-northeast-1' /etc/amazon/efs/efs-utils.conf

# Box Core（Linux arm64）。アーカイブの SHA-256 が違えば、ビルドを失敗させる。
COPY box-release.env /tmp/box-release.env
RUN . /tmp/box-release.env \
    && test "$(uname -m)" = aarch64 \
    && curl -fsSL --retry 3 -o /tmp/box.tar.gz "https://github.com/${BOX_REPO}/releases/download/v${BOX_VERSION}/${BOX_ASSET}" \
    && echo "${BOX_SHA256}  /tmp/box.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/box && tar -xzf /tmp/box.tar.gz -C /opt/box --no-same-owner \
    && rm /tmp/box.tar.gz /tmp/box-release.env \
    && /opt/box/box --version

# Box を動かす一般の利用者。EFS のアクセスポイントの uid と gid に合わせる。
RUN useradd -m -u 1000 probe \
    && install -d -o probe -g probe -m 0700 /home/probe/boxes /home/probe/home /home/probe/ws \
    && mkdir -p /mnt/efs

COPY policy.dw /opt/probe/policy.dw
COPY probe.py /opt/probe/probe.py

EXPOSE 8080 9000
CMD ["python3", "/opt/probe/probe.py"]
