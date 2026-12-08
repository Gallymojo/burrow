FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY burrow ./burrow
COPY web ./web
ENV BURROW_CONFIG=/config/config.yaml BURROW_DATA=/data
VOLUME /data
EXPOSE 8080
CMD ["uvicorn", "burrow.main:app", "--host", "0.0.0.0", "--port", "8080"]
