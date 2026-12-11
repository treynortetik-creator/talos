# The embed service for meaning search: Hugging Face text-embeddings-inference (TEI), CPU build, private network only. Build context: the repository root.
# The model is downloaded at BUILD time at a pinned revision, its weights checked against a pinned sha256, and baked into the image (/models):
# nothing is fetched at start, and no volume is needed. Pins (also in models/env.example, which a test keeps equal): BAAI/bge-base-en-v1.5 @ a5beb1e3e68b9ab74eb54cfd186867f64f240e1a.
# TEI_IMAGE is the x86-64 build, pinned by digest. On Apple Silicon build with --build-arg TEI_IMAGE=<the arm64 digest in models/env.example>.
ARG TEI_IMAGE=ghcr.io/huggingface/text-embeddings-inference@sha256:2538ea1c9640d3763b15af668039d24172d063b42337b0c27796fc2be180c78d

FROM ${TEI_IMAGE} AS weights
ENV MODEL_ID=BAAI/bge-base-en-v1.5 REVISION=a5beb1e3e68b9ab74eb54cfd186867f64f240e1a WEIGHTS_FILE=onnx/model.onnx WEIGHTS_SHA256=9bc579acdba21c253c62a9bf866891355a63ffa3442b52c8a37d75b2ccb91848 HUGGINGFACE_HUB_CACHE=/models
COPY railway/tei/fetch-weights.sh /fetch-weights.sh
RUN /fetch-weights.sh

FROM ${TEI_IMAGE}
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin tei
COPY --from=weights /models /models
COPY railway/tei/entrypoint.sh /app/entrypoint.sh
ENV MODEL_ID=BAAI/bge-base-en-v1.5 REVISION=a5beb1e3e68b9ab74eb54cfd186867f64f240e1a HUGGINGFACE_HUB_CACHE=/models AUTO_TRUNCATE=true MAX_BATCH_TOKENS=2048 MAX_CLIENT_BATCH_SIZE=32 PORT=8080
USER tei
EXPOSE 8080
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["text-embeddings-router", "--json-output"]
