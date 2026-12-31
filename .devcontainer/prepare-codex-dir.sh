#!/usr/bin/env bash
# Ensure the host side directory for Codex exists
HOST_CODEX=${HOME}/.vela-codex
mkdir -p "$HOST_CODEX"
chown $(id -u):$(id -g) "$HOST_CODEX"
