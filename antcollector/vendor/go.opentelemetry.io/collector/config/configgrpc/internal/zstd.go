// Copyright The OpenTelemetry Authors
// Copyright 2017 gRPC authors
// SPDX-License-Identifier: Apache-2.0

package internal // import "go.opentelemetry.io/collector/config/configgrpc/internal"

import (
	"io"
	"sync"
	"sync/atomic"

	"github.com/klauspost/compress/zstd"
	"google.golang.org/grpc/encoding"
)

const ZstdName = "zstd"

var zstdDecoderWindowLimit atomic.Uint64

func init() {
	// Preserve compatibility with default streaming encoders.
	zstdDecoderWindowLimit.Store(8 << 20)
	encoding.RegisterCompressor(NewZstdCodec())
}

// RaiseZstdDecoderWindowLimit applies the largest configured receive limit
// because gRPC registers the codec once for the whole process.
func RaiseZstdDecoderWindowLimit(maxRecvBytes int) {
	if maxRecvBytes <= 0 {
		return
	}
	limit := min(uint64(maxRecvBytes), uint64(zstd.MaxWindowSize))
	for current := zstdDecoderWindowLimit.Load(); limit > current; current = zstdDecoderWindowLimit.Load() {
		if zstdDecoderWindowLimit.CompareAndSwap(current, limit) {
			return
		}
	}
}

type writer struct {
	*zstd.Encoder
	pool *sync.Pool
}

func NewZstdCodec() encoding.Compressor {
	c := &compressor{}
	c.poolCompressor.New = func() any {
		zw, _ := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1), zstd.WithWindowSize(512*1024))
		return &writer{Encoder: zw, pool: &c.poolCompressor}
	}
	return c
}

func (c *compressor) Compress(w io.Writer) (io.WriteCloser, error) {
	z := c.poolCompressor.Get().(*writer)
	z.Encoder.Reset(w)
	return z, nil
}

func (z *writer) Close() error {
	defer z.pool.Put(z)
	return z.Encoder.Close()
}

type pooledDecoder struct {
	*zstd.Decoder
	window uint64
}

type reader struct {
	decoder *pooledDecoder
	pool    *sync.Pool
}

func (c *compressor) Decompress(input io.Reader) (io.Reader, error) {
	window := zstdDecoderWindowLimit.Load()
	decoder, _ := c.poolDecompressor.Get().(*pooledDecoder)
	if decoder != nil && decoder.window != window {
		decoder.Close()
		decoder = nil
	}
	if decoder == nil {
		// Keep decoding synchronous, as in the previous gateway codec.
		newDecoder, err := zstd.NewReader(input, zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxWindow(window))
		if err != nil {
			return nil, err
		}
		decoder = &pooledDecoder{Decoder: newDecoder, window: window}
	} else if err := decoder.Reset(input); err != nil {
		decoder.Close()
		return nil, err
	}
	return &reader{decoder: decoder, pool: &c.poolDecompressor}, nil
}

func (r *reader) Read(p []byte) (int, error) {
	if r.decoder == nil {
		return 0, io.EOF
	}
	return r.decoder.Read(p)
}

// gRPC closes the decoder even when it stops reading before EOF.
func (r *reader) Close() error {
	decoder := r.decoder
	if decoder == nil {
		return nil
	}
	r.decoder = nil
	if err := decoder.Reset(nil); err != nil {
		decoder.Close()
		return err
	}
	r.pool.Put(decoder)
	return nil
}

func (c *compressor) Name() string {
	return ZstdName
}

type compressor struct {
	poolCompressor   sync.Pool
	poolDecompressor sync.Pool
}
