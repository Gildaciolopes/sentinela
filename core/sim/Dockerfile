# Host device simulator (libmosquitto). Build context is the repository root:
#   docker build -f core/sim/Dockerfile -t sentinela-sim:dev .
#   docker build -f core/sim/Dockerfile --target test .       # unit tests of the simulator
FROM debian:bookworm-slim AS build
RUN apt-get update \
    && apt-get install -y --no-install-recommends g++ cmake ninja-build ca-certificates \
       libmosquitto-dev pkg-config \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY core core

# Core and simulator tests; SENTINELA_BUILD_SIM=ON fails if libmosquitto is missing.
FROM build AS test
RUN cmake -S core -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DSENTINELA_BUILD_SIM=ON \
    && cmake --build build \
    && ctest --test-dir build --output-on-failure

FROM build AS binary
RUN cmake -S core -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DSENTINELA_BUILD_SIM=ON \
        -DSENTINELA_BUILD_TESTS=OFF \
    && cmake --build build --target sentinela-sim

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends libmosquitto1 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --no-create-home --uid 10001 sim
COPY --from=binary /src/build/sim/sentinela-sim /usr/local/bin/sentinela-sim
COPY core/sim/scenarios /scenarios
USER sim
ENTRYPOINT ["sentinela-sim"]
CMD ["--scenario", "/scenarios/normal.scn", "--headless"]
