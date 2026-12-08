FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY burrow ./burrow
COPY web ./web
ARG BURROW_VERSION=""
ARG BURROW_BUILT=""
ARG BURROW_REPO=""
ENV BURROW_CONFIG=/config/config.yaml BURROW_DATA=/data \
    BURROW_VERSION=$BURROW_VERSION BURROW_BUILT=$BURROW_BUILT BURROW_REPO=$BURROW_REPO
VOLUME /data
EXPOSE 8080
CMD ["uvicorn", "burrow.main:app", "--host", "0.0.0.0", "--port", "8080"]
