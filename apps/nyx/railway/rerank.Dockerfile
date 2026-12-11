# The rerank service for meaning search: Hugging Face text-embeddings-inference (TEI), CPU build, private network only. Build context: the repository root.
# The model is downloaded at BUILD time at a pinned revision, its weights checked against a pinned sha256, and baked into the image (/models):
# nothing is fetched at start, and no volume is needed. Pins (also in models/env.example, which a test keeps equal): cross-encoder/ms-marco-MiniLM-L6-v2 @ 233902d25c440f23af6f7d6e94d2946bac0bee0a.
# TEI_IMAGE is the x86-64 build, pinned by digest. On Apple Silicon build with --build-arg TEI_IMAGE=<the arm64 digest in models/env.example>.
ARG TEI_IMAGE=ghcr.io/huggingface/text-embeddings-inference@sha256:2538ea1c9640d3763b15af668039d24172d063b42337b0c27796fc2be180c78d

FROM ${TEI_IMAGE} AS weights
ENV MODEL_ID=cross-encoder/ms-marco-MiniLM-L6-v2 REVISION=233902d25c440f23af6f7d6e94d2946bac0bee0a WEIGHTS_FILE=onnx/model.onnx WEIGHTS_SHA256=5d3e70fd0c9ff14b9b5169a51e957b7a9c74897afd0a35ce4bd318150c1d4d4a HUGGINGFACE_HUB_CACHE=/models
COPY railway/tei/fetch-weights.sh /fetch-weights.sh
RUN /fetch-weights.sh

FROM ${TEI_IMAGE}
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin tei
COPY --from=weights /models /models
COPY railway/tei/entrypoint.sh /app/entrypoint.sh
ENV MODEL_ID=cross-encoder/ms-marco-MiniLM-L6-v2 REVISION=233902d25c440f23af6f7d6e94d2946bac0bee0a HUGGINGFACE_HUB_CACHE=/models AUTO_TRUNCATE=true MAX_BATCH_TOKENS=2048 MAX_CLIENT_BATCH_SIZE=32 PORT=8080
USER tei
EXPOSE 8080
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["text-embeddings-router", "--json-output"]
