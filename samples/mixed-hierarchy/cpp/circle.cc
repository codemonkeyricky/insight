#include "base.h"

namespace geo {
class Circle : public Base {
 public:
  double area() const override { return 3.14159; }
};
}  // namespace geo

class Plain : public geo::Base {
 public:
  double area() const override { return 0.0; }
};
