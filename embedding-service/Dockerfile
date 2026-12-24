# Debian slim（glibc）：onnxruntime 原生輪子相容，比 alpine 穩
FROM python:3.11.18-slim
# base image 釋出後 Debian 才修補的系統套件（glibc、openssl、zstd…）在建置時補上
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV PIP_NO_CACHE_DIR=1
# fastembed 模型快取目錄（建議掛 volume，避免每次重啟重新下載）
ENV FASTEMBED_CACHE_PATH=/models
COPY requirements.txt .
# 先升級安裝工具本身（base image 內附的 pip／setuptools 有已知弱點），再裝鎖定版本的相依
RUN pip install --upgrade pip setuptools wheel && pip install -r requirements.txt
COPY main.py .
EXPOSE 8900
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8900"]
